import type { PaseoAgent } from "@getpaseo/client";
import type { SubscriptionEvent, SubscriptionInput } from "@getpaseo/plugin";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import {
  headroomSubscription,
  isClaudeProvider,
  type HeadroomSnapshot,
  type ThresholdInfo,
} from "../shared/headroom";
import { dshProfileName, readDshProfile, resolveDshThreshold } from "./dsh";
import { readThresholdSettings, type ThresholdSettings } from "./settings";
import { readLastAssistantUsage, type TranscriptUsage } from "./transcript";

const DEFAULT_AUTOCOMPACT_PCT = 95;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nonNegativeNumber(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function positiveNumber(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

interface SnapshotBase {
  agentId: string;
  provider: string;
  cwd: string;
  observedAt: string;
}

interface UsageFields {
  contextWindowUsedTokens: number | null;
  contextWindowMaxTokens: number | null;
  outputTokens: number | null;
}

function unavailable(base: SnapshotBase, usage: UsageFields, error: string): HeadroomSnapshot {
  return { ...base, status: "unavailable", usage, error };
}

function inputOnlyTokens(usage: TranscriptUsage): number {
  if (usage.kind === "compaction") return usage.postTokens;
  return usage.inputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens;
}

function requestTokens(usage: TranscriptUsage): number {
  if (usage.kind === "compaction") return usage.postTokens;
  return inputOnlyTokens(usage) + usage.outputTokens;
}

/**
 * 按 statusline 口径计算压缩阈值。Paseo 还没报告窗口时无法取 min，只能按自动压缩窗口计算；
 * 如果模型真实窗口比自动压缩窗口小，这样算出的阈值偏高，剩余量只是上界。
 */
function resolveThreshold(
  settings: ThresholdSettings,
  maxTokens: number | null,
): { threshold: Extract<ThresholdInfo, { kind: "claude" }> } | { error: string } {
  const autoWindow = settings.autoWindow?.value ?? maxTokens;
  if (autoWindow === null) {
    return {
      error: "Paseo 未报告 context window，settings 也没有设置 CLAUDE_CODE_AUTO_COMPACT_WINDOW",
    };
  }
  const pct = settings.pct?.value ?? DEFAULT_AUTOCOMPACT_PCT;
  const effectiveWindow = maxTokens === null ? autoWindow : Math.min(autoWindow, maxTokens);
  const value = Math.floor((effectiveWindow * pct) / 100);
  if (value <= 0) return { error: "压缩阈值计算结果为 0" };
  return {
    threshold: {
      kind: "claude",
      value,
      autoWindow,
      autoSource: settings.autoWindow ? "settings" : "window",
      autoFile: settings.autoWindow?.file ?? null,
      pct,
      pctSource: settings.pct ? "settings" : "default",
      pctFile: settings.pct?.file ?? null,
    },
  };
}

function thresholdSnapshot(
  base: SnapshotBase,
  usage: UsageFields,
  used: number,
  includesOutput: boolean,
  threshold: ThresholdInfo,
): HeadroomSnapshot {
  return {
    ...base,
    status: "threshold",
    usage,
    used,
    includesOutput,
    threshold,
    remaining: threshold.value - used,
    usedPct: (used * 100) / threshold.value,
  };
}

async function buildClaudeSnapshot(
  base: SnapshotBase,
  cwd: string,
  usage: UsageFields,
  used: number,
  includesOutput: boolean,
): Promise<HeadroomSnapshot> {
  let settings;
  try {
    settings = await readThresholdSettings(cwd);
  } catch (error) {
    return unavailable(base, usage, errorMessage(error));
  }
  const resolved = resolveThreshold(settings, usage.contextWindowMaxTokens);
  if ("error" in resolved) return unavailable(base, usage, resolved.error);
  return thresholdSnapshot(base, usage, used, includesOutput, resolved.threshold);
}

async function buildDshSnapshot(
  base: SnapshotBase,
  provider: string,
  model: string | null,
  usage: UsageFields,
  used: number,
): Promise<HeadroomSnapshot> {
  let profile;
  try {
    profile = await readDshProfile(provider, model);
  } catch (error) {
    return unavailable(base, usage, errorMessage(error));
  }
  if (!profile) return unavailable(base, usage, "未知的 DSH provider");

  const window = usage.contextWindowMaxTokens ?? profile.model?.contextWindow ?? null;
  if (window === null) {
    return unavailable(base, usage, "Paseo 未报告 context window，DSH 配置里也没有 contextWindow");
  }
  const resolved = resolveDshThreshold(
    profile,
    window,
    usage.contextWindowMaxTokens === null ? "profile" : "paseo",
  );
  if ("error" in resolved) return unavailable(base, usage, resolved.error);

  return thresholdSnapshot(
    base,
    { ...usage, contextWindowMaxTokens: window },
    used,
    false,
    resolved.threshold,
  );
}

/**
 * 计算一个 agent 的上下文余量快照。
 * Claude provider 的 used 与 ~/.claude/statusline-command.sh 精确一致；DSH 按 compaction-basic
 * 的阈值计算；其他 provider 只展示原始窗口。
 */
export async function buildSnapshot(agent: PaseoAgent): Promise<HeadroomSnapshot> {
  const base = {
    agentId: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    observedAt: new Date().toISOString(),
  };
  const claudeProvider = isClaudeProvider(agent.provider);
  const dshProvider = dshProfileName(agent.provider) !== null;
  const transcriptUsage = claudeProvider
    ? await readLastAssistantUsage(agent.persistence?.sessionId)
    : null;

  const lastUsage = agent.lastUsage;
  if (!lastUsage) {
    if (!transcriptUsage) return { ...base, status: "no_usage" };

    // Paseo 重启或 agent 卸载后不保留 lastUsage，但 transcript 里还有压缩后的 token 数
    // 或最后一条主链 assistant 的 usage，可以恢复 statusline 口径的 used。
    // usage 字段描述 Paseo 原始 usage，恢复值不属于它，因此保持 null。
    return buildClaudeSnapshot(
      base,
      agent.cwd,
      { contextWindowUsedTokens: null, contextWindowMaxTokens: null, outputTokens: null },
      inputOnlyTokens(transcriptUsage),
      false,
    );
  }

  const usedRaw = nonNegativeNumber(lastUsage.contextWindowUsedTokens);
  const maxTokens = positiveNumber(lastUsage.contextWindowMaxTokens);
  const outputTokens = nonNegativeNumber(lastUsage.outputTokens);
  const rawUsage = {
    contextWindowUsedTokens: usedRaw,
    contextWindowMaxTokens: maxTokens,
    outputTokens,
  };

  if (usedRaw === null) {
    return unavailable(base, rawUsage, "Paseo 未提供有效的 contextWindowUsedTokens");
  }
  const usage = {
    contextWindowUsedTokens: usedRaw,
    contextWindowMaxTokens: maxTokens,
    outputTokens,
  };

  if (dshProvider) {
    return buildDshSnapshot(
      base,
      agent.provider,
      agent.runtimeInfo?.model ?? agent.model ?? null,
      usage,
      usedRaw,
    );
  }

  if (!claudeProvider) {
    if (maxTokens === null) {
      return unavailable(base, usage, "Paseo 未提供有效的 contextWindowMaxTokens");
    }
    // 非 Claude provider 不猜压缩阈值，只按 Paseo 的原始窗口口径展示
    return {
      ...base,
      status: "raw",
      usage: { ...usage, contextWindowMaxTokens: maxTokens },
      remaining: maxTokens - usedRaw,
      usedPct: (usedRaw * 100) / maxTokens,
    };
  }

  // statusline 的 total_input_tokens 是 input-only，Paseo 的 contextWindowUsedTokens 含 output。
  // 先尝试用 transcript 的用量按 statusline 口径精确计算：
  // assistant 是 input + cache_creation + cache_read + output，压缩边界是 postTokens，
  // 两者都应正好等于 contextWindowUsedTokens。
  let used: number | null = null;
  let includesOutput = false;
  if (transcriptUsage && requestTokens(transcriptUsage) === usedRaw) {
    used = inputOnlyTokens(transcriptUsage);
  }

  if (used === null) {
    // transcript 还没写入当前消息或不可用时，Paseo 的 outputTokens 是结果消息里的累计值，
    // 无法可靠扣成 input-only。这里直接用原始值，宁可少报余量，也不静默低估已用。
    used = usedRaw;
    includesOutput = true;
  }

  return buildClaudeSnapshot(base, agent.cwd, usage, used, includesOutput);
}

type HeadroomSubscriptionInput = SubscriptionInput<typeof headroomSubscription>;
type HeadroomSubscriptionEvent = SubscriptionEvent<typeof headroomSubscription>;

function signatureOf(snapshot: HeadroomSnapshot): string {
  // observedAt 只表示推送时间，不参与内容是否变化的判断
  const copy: Record<string, unknown> = { ...snapshot };
  delete copy.observedAt;
  return JSON.stringify(copy);
}

/**
 * 订阅一个 agent 的 usage 更新。先用 agents.list 的订阅快照拿到当前值，
 * 之后只在该 agent 的 agent_update 到达时重新计算并推送。
 */
export async function watchAgentHeadroom(
  { agentId }: HeadroomSubscriptionInput,
  { paseo, push, signal }: PluginSubscriptionContext<HeadroomSubscriptionEvent>,
): Promise<void> {
  let lastSignature: string | null = null;
  // 串行处理更新，避免异步读 settings 后乱序推送旧值
  let chain = Promise.resolve();

  const publish = (agent: PaseoAgent): void => {
    chain = chain
      .then(async () => {
        if (signal.aborted) return;
        const snapshot = await buildSnapshot(agent);
        const signature = signatureOf(snapshot);
        if (signature === lastSignature) return;
        lastSignature = signature;
        await push(snapshot);
      })
      .catch((error: unknown) => {
        if (!signal.aborted) console.error("[context-headroom] 推送上下文余量失败", error);
      });
  };

  const findAgent = (entries: readonly { agent: PaseoAgent }[]): PaseoAgent | null =>
    entries.find((entry) => entry.agent.id === agentId)?.agent ?? null;

  const observation = await paseo.agents.list({ subscribe: {}, signal });
  const initial = findAgent(observation.entries);
  if (initial) {
    publish(initial);
  } else {
    try {
      const refreshed = await paseo.agents.ref(agentId).refresh();
      if (refreshed?.agent) publish(refreshed.agent);
    } catch (error) {
      if (!signal.aborted) {
        console.error(`[context-headroom] 读取 agent ${agentId} 快照失败`, errorMessage(error));
      }
    }
  }

  observation.subscription.subscribe({
    snapshot: ({ entries }) => {
      const agent = findAgent(entries);
      if (agent) publish(agent);
    },
    update: (message) => {
      if (message.type !== "agent_update") return;
      const update = message.payload;
      if (update.kind === "upsert" && update.agent.id === agentId) publish(update.agent);
    },
    error: (error) => {
      if (!signal.aborted) {
        console.error(`[context-headroom] agent ${agentId} 更新订阅失败`, errorMessage(error));
      }
    },
  });

  // 订阅要保持在 signal abort 之前不结束；handler 的 promise resolve 会关闭订阅
  await new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}
