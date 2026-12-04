import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { ThresholdInfo } from "../shared/headroom";

/**
 * DSH 的 compaction-basic 默认值。插件只读取用户 profile 的 patch 层，
 * 这里补上 DSH 0.2.3 的默认配置；DSH 改默认值时同步更新。
 */
const DEFAULT_THRESHOLD_RATIO = 0.8;
const DEFAULT_HEADROOM_TOKENS = 65_536;
const DEEPSEEK_DEFAULT_MAX_TOKENS = 256_000;

type YamlScalar = string | number | boolean | null;
type YamlValue = YamlScalar | YamlValue[] | { [key: string]: YamlValue };
type YamlRecord = { [key: string]: YamlValue };

interface YamlLine {
  indent: number;
  content: string;
  lineNo: number;
}

export interface DshModelPolicy {
  provider: string;
  model: string;
  thresholdRatio: number | null;
  headroomTokens: number | null;
}

export interface DshModelSettings {
  contextWindow: number | null;
  outputTokens: number | null;
  outputSource: "settings" | "adapter-default" | "unknown";
  outputFile: string | null;
}

export interface DshProfile {
  profile: string;
  file: string;
  enabled: boolean;
  auto: boolean;
  ratio: number;
  ratioSource: "settings" | "default";
  ratioFile: string | null;
  headroomTokens: number;
  headroomSource: "settings" | "default";
  headroomFile: string | null;
  policy: DshModelPolicy | null;
  model: DshModelSettings | null;
}

const patchCache = new Map<string, { mtimeMs: number; size: number; entries: YamlRecord[] }>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function isYamlRecord(value: YamlValue | undefined): value is YamlRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function displayPath(path: string): string {
  const home = homedir();
  if (path === home) return "~";
  if (path.startsWith(`${home}${sep}`)) return `~${path.slice(home.length)}`;
  return path;
}

function dshHomeDir(): string {
  return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}

/**
 * DSH provider 对应的 profile。native provider 固定 paseo；ACP provider 用 acp。
 * 其他 provider 返回 null，交给原始窗口分支。
 */
export function dshProfileName(provider: string): string | null {
  if (provider === "deepseek-harness-native") {
    return process.env.DSH_PASEO_PROFILE ?? "paseo";
  }
  if (provider === "dsh") return "acp";
  return null;
}

function stripComment(line: string): string {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quote !== null) {
      if (quote === '"' && character === "\\") {
        index += 1;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "#" && (index === 0 || /\s/.test(line[index - 1]))) {
      return line.slice(0, index);
    }
  }
  return line;
}

function splitKeyValue(text: string): [key: string, value: string] | null {
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quote !== null) {
      if (quote === '"' && character === "\\") {
        index += 1;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === ":" && (index + 1 === text.length || /\s/.test(text[index + 1]))) {
      return [text.slice(0, index).trim(), text.slice(index + 1).trim()];
    }
  }
  return null;
}

function parseKey(text: string): string {
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value === "string") return value;
    } catch {
      // 引号不合法时保留原键名，后续按未知键忽略，不在这里猜。
    }
  }
  return text;
}

function parseScalar(text: string, location: string): YamlScalar {
  if (text.startsWith("!!js")) {
    throw new Error(`${location}: 不支持 !!js 表达式`);
  }
  if (text.startsWith("'")) {
    if (!text.endsWith("'") || text.length < 2) {
      throw new Error(`${location}: 单引号没有闭合`);
    }
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (text.startsWith('"')) {
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value !== "string") throw new Error("not a string");
      return value;
    } catch {
      throw new Error(`${location}: 双引号没有闭合`);
    }
  }
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "null" || text === "~" || text === "") return null;
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return Number(text);
  // flow style 只可能出现在与阈值无关的字段里；保留原文，避免因为
  // 一个 defaultInput: [text, image] 就让整个 profile 不可用。
  return text;
}

/**
 * 只解析 DSH patch 用到的 YAML 子集：缩进 map/list、标量、注释。
 * 不支持的 anchor 或 !!js 会抛错；flow style 保留为字符串，阈值字段
 * 需要时再按类型校验。
 */
function parseYamlDocument(text: string, label: string): YamlValue {
  const lines: YamlLine[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const withoutComment = stripComment(raw);
    if (withoutComment.trim() === "") return;
    const indentMatch = /^[ ]*/.exec(withoutComment);
    const indent = indentMatch ? indentMatch[0].length : 0;
    const content = withoutComment.slice(indent).trimEnd();
    if (content === "") return;
    lines.push({ indent, content, lineNo: index + 1 });
  });

  if (lines.length === 0) return [];
  if (lines.length === 1 && lines[0].content === "[]") return [];

  let index = 0;
  const locationOf = (line: YamlLine): string => `${label}:${line.lineNo}`;

  function parseNode(indent: number): YamlValue {
    const line = lines[index];
    if (!line || line.indent < indent) return null;
    return line.content === "-" || line.content.startsWith("- ")
      ? parseList(indent)
      : parseMap(indent);
  }

  function parseChild(parentIndent: number): YamlValue {
    const next = lines[index];
    if (!next || next.indent <= parentIndent) return null;
    return parseNode(next.indent);
  }

  function parseList(indent: number): YamlValue[] {
    const items: YamlValue[] = [];
    while (index < lines.length) {
      const line = lines[index];
      if (line.indent < indent) break;
      if (line.indent !== indent || (line.content !== "-" && !line.content.startsWith("- "))) {
        throw new Error(`${locationOf(line)}: 期望列表项`);
      }
      const rest = line.content.slice(1).trimStart();
      if (rest === "") {
        index += 1;
        const next = lines[index];
        items.push(next && next.indent > indent ? parseNode(next.indent) : null);
        continue;
      }
      const pair = splitKeyValue(rest);
      if (!pair) {
        items.push(parseScalar(rest, locationOf(line)));
        index += 1;
        continue;
      }
      index += 1;
      const item: YamlRecord = {};
      item[parseKey(pair[0])] =
        pair[1] === "" ? parseChild(indent + 2) : parseScalar(pair[1], locationOf(line));
      parseMapEntries(item, indent + 2);
      items.push(item);
    }
    return items;
  }

  function parseMapEntries(target: YamlRecord, indent: number): YamlRecord {
    while (index < lines.length) {
      const line = lines[index];
      if (line.indent < indent) break;
      if (line.indent > indent) throw new Error(`${locationOf(line)}: 缩进不一致`);
      if (line.content === "-" || line.content.startsWith("- ")) {
        throw new Error(`${locationOf(line)}: 期望键值对`);
      }
      const pair = splitKeyValue(line.content);
      if (!pair) throw new Error(`${locationOf(line)}: 期望键值对`);
      index += 1;
      target[parseKey(pair[0])] =
        pair[1] === "" ? parseChild(indent) : parseScalar(pair[1], locationOf(line));
    }
    return target;
  }

  function parseMap(indent: number): YamlRecord {
    return parseMapEntries({}, indent);
  }

  const value = parseNode(lines[0].indent);
  if (index !== lines.length) {
    throw new Error(`${label}:${lines[index].lineNo}: 多余的内容`);
  }
  return value;
}

async function readPatchFile(path: string): Promise<YamlRecord[]> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if (isMissingFile(error)) {
      patchCache.delete(path);
      return [];
    }
    throw new Error(`读取 ${displayPath(path)} 失败: ${errorMessage(error)}`, { cause: error });
  }
  if (!info.isFile()) {
    throw new Error(`${displayPath(path)} 不是文件`);
  }

  const cached = patchCache.get(path);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return cached.entries;
  }

  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new Error(`读取 ${displayPath(path)} 失败: ${errorMessage(error)}`, { cause: error });
  }

  let parsed: YamlValue;
  try {
    parsed = parseYamlDocument(text, displayPath(path));
  } catch (error) {
    throw new Error(errorMessage(error), { cause: error });
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${displayPath(path)} 顶层必须是 YAML 数组`);
  }
  const entries = parsed.filter(isYamlRecord);
  patchCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, entries });
  return entries;
}

function positiveInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

function nonNegativeInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function readRatio(value: YamlValue | undefined, location: string): number | null {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error(`${location} 的 thresholdRatio 必须在 (0, 1] 之间`);
  }
  return value;
}

function readHeadroom(value: YamlValue | undefined, location: string): number | null {
  if (value === undefined) return null;
  const tokens = nonNegativeInteger(value);
  if (tokens === null) {
    throw new Error(`${location} 的 headroomTokens 必须是非负整数`);
  }
  return tokens;
}

interface CompactionSettings {
  enabled: boolean;
  auto: boolean;
  ratio: number | null;
  headroomTokens: number | null;
  policies: DshModelPolicy[];
}

function readCompaction(entries: YamlRecord[], file: string): CompactionSettings {
  // DSH 的 patch 按顺序覆盖字段；同一个 id 的后续 patch 只改自己提供的键。
  // config 是整体替换，不是深合并，所以这里也用整体替换。
  let found = false;
  let enabled = true;
  let config: YamlRecord = {};
  for (const entry of entries) {
    if (entry.id !== "compaction-basic") continue;
    found = true;
    if (entry.disabled !== undefined) {
      if (typeof entry.disabled !== "boolean") {
        throw new Error(`${file} 的 compaction-basic.disabled 必须是布尔值`);
      }
      enabled = !entry.disabled;
    }
    if (entry.config !== undefined) {
      if (!isYamlRecord(entry.config)) {
        throw new Error(`${file} 的 compaction-basic.config 必须是对象`);
      }
      config = entry.config;
    }
  }
  if (!found) {
    return { enabled: true, auto: true, ratio: null, headroomTokens: null, policies: [] };
  }

  const auto = config.auto;
  if (auto !== undefined && typeof auto !== "boolean") {
    throw new Error(`${file} 的 compaction-basic.auto 必须是布尔值`);
  }

  const policies: DshModelPolicy[] = [];
  if (config.modelPolicies !== undefined) {
    if (!Array.isArray(config.modelPolicies)) {
      throw new Error(`${file} 的 compaction-basic.modelPolicies 必须是数组`);
    }
    config.modelPolicies.forEach((item, index) => {
      if (!isYamlRecord(item)) {
        throw new Error(`${file} 的 compaction-basic.modelPolicies[${index}] 必须是对象`);
      }
      const provider = item.provider;
      const model = item.model;
      if (typeof provider !== "string" || provider === "" || typeof model !== "string" || model === "") {
        throw new Error(`${file} 的 compaction-basic.modelPolicies[${index}] 必须带 provider 和 model`);
      }
      policies.push({
        provider,
        model,
        thresholdRatio: readRatio(
          item.thresholdRatio,
          `${file} compaction-basic.modelPolicies[${index}]`,
        ),
        headroomTokens: readHeadroom(
          item.headroomTokens,
          `${file} compaction-basic.modelPolicies[${index}]`,
        ),
      });
    });
  }

  return {
    enabled,
    auto: auto !== false,
    ratio: readRatio(config.thresholdRatio, `${file} compaction-basic`),
    headroomTokens: readHeadroom(config.headroomTokens, `${file} compaction-basic`),
    policies,
  };
}

function parseModelRoute(model: string | null): { provider: string; model: string } | null {
  if (model === null) return null;
  // ACP 把完整路由编码成 JSON 二元组，例如 ["deepseek-official","deepseek-flash"]；
  // native provider 直接用 provider/model。
  if (model.startsWith("[")) {
    try {
      const value: unknown = JSON.parse(model);
      if (
        Array.isArray(value) &&
        value.length === 2 &&
        typeof value[0] === "string" &&
        value[0] !== "" &&
        typeof value[1] === "string" &&
        value[1] !== ""
      ) {
        return { provider: value[0], model: value[1] };
      }
    } catch {
      // 不是合法 JSON 时继续按 provider/model 处理。
    }
  }
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return null;
  return { provider: model.slice(0, slash), model: model.slice(slash + 1) };
}

type LlmAdapter = "deepseek" | "pi-ai" | "unknown";

interface LlmMatch {
  entry: YamlRecord;
  config: YamlRecord;
  model: YamlRecord | null;
  providerConfig: YamlRecord | null;
  adapter: LlmAdapter;
}

function llmAdapter(entry: YamlRecord): LlmAdapter {
  const name = typeof entry.name === "string" ? entry.name : "";
  const id = typeof entry.id === "string" ? entry.id : "";
  if (name.includes("dsh-llm-deepseek") || id === "llm-deepseek") return "deepseek";
  if (name.includes("dsh-llm-pi-ai") || id === "llm-pi-ai") return "pi-ai";
  return "unknown";
}

function matchModel(models: YamlValue | undefined, modelId: string): YamlRecord | null {
  if (!Array.isArray(models)) return null;
  return (
    models.find(
      (candidate): candidate is YamlRecord =>
        isYamlRecord(candidate) && candidate.id === modelId,
    ) ?? null
  );
}

function findLlmModel(
  entries: YamlRecord[],
  route: { provider: string; model: string } | null,
): LlmMatch | null {
  const llmEntries = entries.filter((entry) => {
    const id = typeof entry.id === "string" ? entry.id : "";
    const name = typeof entry.name === "string" ? entry.name : "";
    return id.startsWith("llm-") || name.includes("@deepseek-ai/dsh-llm-");
  });

  if (route === null) {
    if (llmEntries.length !== 1) return null;
    const only = llmEntries[0];
    if (!isYamlRecord(only.config)) return null;
    return {
      entry: only,
      config: only.config,
      model: null,
      providerConfig: null,
      adapter: llmAdapter(only),
    };
  }

  const candidates: LlmMatch[] = [];
  let deepseekFallback: LlmMatch | null = null;
  let piAiRouteFallback: LlmMatch | null = null;

  for (const entry of llmEntries) {
    if (!isYamlRecord(entry.config)) continue;
    const config = entry.config;
    const adapter = llmAdapter(entry);

    const model = matchModel(config.models, route.model);
    if (model) {
      const match = { entry, config, model, providerConfig: null, adapter };
      if (adapter === "deepseek" && route.provider.startsWith("deepseek")) return match;
      candidates.push(match);
    }
    if (
      deepseekFallback === null &&
      adapter === "deepseek" &&
      route.provider.startsWith("deepseek")
    ) {
      deepseekFallback = {
        entry,
        config,
        model: null,
        providerConfig: null,
        adapter,
      };
    }

    if (isYamlRecord(config.providers)) {
      for (const [provider, providerValue] of Object.entries(config.providers)) {
        if (!isYamlRecord(providerValue)) continue;
        const hasModels =
          Array.isArray(providerValue.models) && providerValue.models.length > 0;
        let providerModel = hasModels
          ? matchModel(providerValue.models, route.model)
          : null;
        // modelOverrides 只在没有 models 列表时生效，且 maxTokens 才是请求默认值。
        if (!hasModels && isYamlRecord(providerValue.modelOverrides)) {
          const override = providerValue.modelOverrides[route.model];
          if (isYamlRecord(override)) providerModel = override;
        }
        if (providerModel) {
          const match = {
            entry,
            config,
            model: providerModel,
            providerConfig: providerValue,
            adapter,
          };
          if (provider === route.provider) return match;
          candidates.push(match);
        }
        if (provider === route.provider && piAiRouteFallback === null) {
          piAiRouteFallback = {
            entry,
            config,
            model: null,
            providerConfig: providerValue,
            adapter,
          };
        }
      }
    }
  }

  if (candidates.length > 0) {
    if (route.provider.startsWith("deepseek")) {
      const deepseek = candidates.find((candidate) => candidate.adapter === "deepseek");
      if (deepseek) return deepseek;
      if (deepseekFallback) return deepseekFallback;
    }
    const piAi = candidates.find((candidate) => candidate.adapter === "pi-ai");
    if (piAi) return piAi;
    return candidates[0];
  }
  if (deepseekFallback) return deepseekFallback;
  if (piAiRouteFallback) return piAiRouteFallback;

  // 模型不在 catalog 里时，DSH 仍会使用适配器的连接级默认值。
  if (llmEntries.length !== 1) return null;
  const only = llmEntries[0];
  if (!isYamlRecord(only.config)) return null;
  return {
    entry: only,
    config: only.config,
    model: null,
    providerConfig: null,
    adapter: llmAdapter(only),
  };
}

function readModelSettings(
  entries: YamlRecord[],
  route: { provider: string; model: string } | null,
  file: string,
): DshModelSettings | null {
  const match = findLlmModel(entries, route);
  if (!match) {
    // ACP profile 没有自己的 patch 条目时，仍能从路由前缀认出 DeepSeek 适配器。
    if (route !== null && route.provider.startsWith("deepseek")) {
      return {
        contextWindow: null,
        outputTokens: DEEPSEEK_DEFAULT_MAX_TOKENS,
        outputSource: "adapter-default",
        outputFile: null,
      };
    }
    return null;
  }

  const contextWindowValue =
    match.model?.contextWindow ??
    match.providerConfig?.defaultContextWindow ??
    match.config.defaultContextWindow ??
    match.config.contextWindow;
  const contextWindow = contextWindowValue === undefined
    ? null
    : positiveInteger(contextWindowValue);
  if (contextWindowValue !== undefined && contextWindow === null) {
    throw new Error(`${file} 模型 contextWindow 必须是正整数`);
  }

  // pi-ai 的 defaultMaxTokens 只用于补齐模型容量，不会成为请求上限；
  // 只有 models[].maxTokens 或 modelOverrides[].maxTokens 才是部署配置。
  const configuredOutput =
    match.adapter === "pi-ai"
      ? match.model?.maxTokens
      : match.adapter === "deepseek"
        ? match.model?.maxTokens ??
          match.config.maxTokens ??
          match.config.defaultMaxTokens
        : match.model?.maxTokens;
  if (configuredOutput !== undefined) {
    const outputTokens = positiveInteger(configuredOutput);
    if (outputTokens === null) throw new Error(`${file} 模型 maxTokens 必须是正整数`);
    return { contextWindow, outputTokens, outputSource: "settings", outputFile: file };
  }

  if (match.adapter === "deepseek") {
    return {
      contextWindow,
      outputTokens: DEEPSEEK_DEFAULT_MAX_TOKENS,
      outputSource: "adapter-default",
      outputFile: null,
    };
  }

  return { contextWindow, outputTokens: null, outputSource: "unknown", outputFile: null };
}

/**
 * 读取 DSH profile 的 patch 层，得到压缩阈值、模型窗口和输出预留。
 * 读不到文件时按 DSH 默认值处理；配置非法时抛错，不伪造阈值。
 */
export async function readDshProfile(
  provider: string,
  model: string | null,
): Promise<DshProfile | null> {
  const profileName = dshProfileName(provider);
  if (profileName === null) return null;

  const path = join(dshHomeDir(), "profiles", profileName, "cordis.patch.yml");
  const entries = await readPatchFile(path);
  const file = displayPath(path);
  const compaction = readCompaction(entries, file);
  const route = parseModelRoute(model);
  const policy =
    route === null
      ? null
      : compaction.policies.find(
          (candidate) =>
            candidate.provider === route.provider && candidate.model === route.model,
        ) ?? null;

  const policyRatio = policy?.thresholdRatio ?? null;
  const policyHeadroom = policy?.headroomTokens ?? null;
  const ratio = policyRatio ?? compaction.ratio ?? DEFAULT_THRESHOLD_RATIO;
  const headroomTokens = policyHeadroom ?? compaction.headroomTokens ?? DEFAULT_HEADROOM_TOKENS;
  const ratioFromSettings = policyRatio !== null || compaction.ratio !== null;
  const headroomFromSettings = policyHeadroom !== null || compaction.headroomTokens !== null;

  return {
    profile: profileName,
    file,
    enabled: compaction.enabled,
    auto: compaction.auto,
    ratio,
    ratioSource: ratioFromSettings ? "settings" : "default",
    ratioFile: ratioFromSettings ? file : null,
    headroomTokens,
    headroomSource: headroomFromSettings ? "settings" : "default",
    headroomFile: headroomFromSettings ? file : null,
    policy,
    model: readModelSettings(entries, route, file),
  };
}

/**
 * 按 DSH compaction-basic 的口径计算阈值。
 * outputSource 为 unknown 时按 0 计算，阈值只是上界。
 */
export function resolveDshThreshold(
  profile: DshProfile,
  contextWindow: number,
  contextWindowSource: "paseo" | "profile",
): { threshold: Extract<ThresholdInfo, { kind: "dsh" }> } | { error: string } {
  if (!profile.enabled) {
    return { error: `DSH 的 compaction-basic 已在 ${profile.file} 禁用` };
  }
  if (!profile.auto) {
    return { error: "DSH 自动压缩已禁用（compaction-basic.auto=false）" };
  }

  const outputTokens = profile.model?.outputTokens ?? 0;
  const pressureBudget = contextWindow - outputTokens - profile.headroomTokens;
  if (pressureBudget <= 0) {
    return {
      error: `DSH 压缩预算为 0：窗口 ${contextWindow} - 输出 ${outputTokens} - 余量 ${profile.headroomTokens}`,
    };
  }

  const value = Math.floor(Math.min(contextWindow * profile.ratio, pressureBudget));
  if (value <= 0) return { error: "DSH 压缩阈值计算结果为 0" };

  return {
    threshold: {
      kind: "dsh",
      value,
      contextWindow,
      contextWindowSource,
      contextWindowFile: contextWindowSource === "profile" ? profile.file : null,
      ratio: profile.ratio,
      ratioSource: profile.ratioSource,
      ratioFile: profile.ratioFile,
      headroomTokens: profile.headroomTokens,
      headroomSource: profile.headroomSource,
      headroomFile: profile.headroomFile,
      outputTokens,
      outputSource: profile.model?.outputSource ?? "unknown",
      outputFile: profile.model?.outputFile ?? null,
      modelPolicy: profile.policy ? `${profile.policy.provider}/${profile.policy.model}` : null,
    },
  };
}
