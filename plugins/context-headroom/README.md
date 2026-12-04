# context-headroom

Paseo 插件：在 composer 显示当前 agent 的上下文余量。Claude Code provider 的数值口径与 plusls 的 `~/.claude/statusline-command.sh` 一致，DSH provider 按 DSH 自己的 compaction-basic 口径计算。

## 截图

![composer pill 和 popover](docs/popover.png)

## 显示

- composer pill 标题为「上下文余量」，label 形如 `70% · 72k`
- 点击 pill 打开 popover，显示已用 / 压缩阈值、已用百分比、剩余 token、进度条、窗口长度、阈值来源、provider 和更新时间
- 已用超过压缩阈值时 label 显示 `超过 12k`，popover 显示「已超过压缩阈值」，差额保留为负数
- 没有 usage 且 transcript 也读不到时 label 显示「无数据」
- 非 Claude、非 DSH provider 只显示 Paseo 原始窗口的 used / max 和剩余，并在 popover 标注「压缩阈值未知」

## 数据口径

Claude provider 的 used 优先从 Claude Code transcript 读取：

```text
used      = 最后一条主链 assistant 的 input_tokens + cache_creation_input_tokens + cache_read_input_tokens
            压缩刚结束时改用 compact_boundary 的 compactMetadata.postTokens
auto      = env.CLAUDE_CODE_AUTO_COMPACT_WINDOW，未设置时用 contextWindowMaxTokens
pct       = env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE，未设置时用 95
threshold = floor(min(auto, contextWindowMaxTokens) * pct / 100)
remaining = threshold - used
usedPct   = used * 100 / threshold
```

这样与 statusline 的 `total_input_tokens` 同源。插件会用 transcript 的 request usage（assistant 的 input + cache + output，或压缩边界的 `postTokens`）与 Paseo 的 `contextWindowUsedTokens` 做一致性校验，只有相等时才采用。

Paseo daemon 重启或 agent 卸载后不会保留 `lastUsage`。这种情况下插件直接读 transcript，用压缩后的 `postTokens` 或最后一条主链 assistant 的 input-only usage 恢复展示；恢复展示需要 settings 里设置了 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`，否则显示不可用。非 Claude、非 DSH provider 没有这个来源，仍然显示「无数据」。

Paseo 还没报告 `contextWindowMaxTokens` 时（常见于自定义模型的首轮，Paseo 要等本轮 result 才知道窗口），如果 settings 设置了 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`，就用它计算 threshold，popover 把窗口标为未知，剩余量标为上界；两个来源都没有时显示不可用。这相当于假设模型窗口不小于自动压缩窗口；如果模型真实窗口更小，阈值会被高估。Claude Code 自己知道真实窗口，statusline 不受这个假设影响。

transcript 还没写入当前消息或不可用时，Paseo 的 `outputTokens` 是结果消息里的累计值，无法可靠扣成 input-only。此时直接用 `contextWindowUsedTokens` 原始值，并在 popover 标注「已用 token 包含输出」。宁可少报余量，也不静默低估已用。

transcript 位于 `~/.claude/projects/<project>/<sessionId>.jsonl`。插件只解析 usage 数字，不读取、不记录消息正文。

Claude 阈值设置按 user -> project -> local 顺序读取：

- `~/.claude/settings.json`
- `<agent.cwd>/.claude/settings.json`
- `<agent.cwd>/.claude/settings.local.json`

只读取 `env.CLAUDE_CODE_AUTO_COMPACT_WINDOW` 和 `env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` 两个键。文件不存在视为未设置；JSON 损坏或值非法时 popover 显示错误，不伪造阈值。Claude 阈值设置不读取 daemon 的 `process.env`。

DSH provider（native `deepseek-harness-native` 和 ACP `dsh`）的 used 直接取 Paseo 的 `contextWindowUsedTokens`，也就是 DSH 的 `contextPressure`，不做 transcript 校验。压缩阈值按 DSH `compaction-basic` 的公式计算：

```text
ratio     = compaction-basic.thresholdRatio，范围 (0, 1]，未配置时用 0.8
headroom  = compaction-basic.headroomTokens，未配置时用 65536
output    = 当前路由模型的请求上限：DeepSeek 适配器默认 256000；pi-ai 只认 profile 显式配置的 maxTokens
threshold = floor(min(contextWindowMaxTokens * ratio, contextWindowMaxTokens - output - headroom))
```

`contextWindowMaxTokens` 缺失时，插件从 DSH profile 的模型 `contextWindow` 读取，并在 popover 标注来源。`thresholdRatio`、`headroomTokens` 和模型的 `maxTokens` 优先从 profile 读取；没有显式配置时，`thresholdRatio` 和 `headroomTokens` 用 DSH 默认值，DeepSeek 的输出预留用适配器默认 256000，pi-ai 的输出预留按 0 计算。popover 会标注「DSH 默认」「DSH 适配器默认」或上界。

DSH 配置从以下文件读取：

- native provider：`~/.dsh/profiles/paseo/cordis.patch.yml`，`DSH_PASEO_PROFILE` 可覆盖 `paseo`
- ACP provider：`~/.dsh/profiles/acp/cordis.patch.yml`

`DSH_HOME` 设置时替换 `~/.dsh`。插件只解析这个 patch 层里的 `thresholdRatio`、`headroomTokens`、`modelPolicies` 和模型 `contextWindow` / `maxTokens`，不读取 DSH 的会话或消息内容。

数值通过插件 subscription 和 Paseo agent subscribe 推送，不做轮询。

## 安装

要求 Paseo 0.17.1 或更高版本。从 GitHub 的 monorepo 子目录安装：

```bash
paseo plugin install github:plusls/paseo-plugins:plugins/context-headroom
```

本地开发时在仓库根目录执行：

```bash
paseo plugin install "$PWD/plugins/context-headroom"
```

从 tgz 安装：

```bash
pnpm --filter context-headroom pack --pack-destination "$PWD/dist"
tar -xzf dist/context-headroom-<version>.tgz
paseo plugin install "/绝对路径/package"
```

同一 daemon 已安装同 ID 插件时先执行 `paseo plugin remove context-headroom`。移除目录插件只删除配置，不删除源码目录。

## 打包

插件没有运行时依赖，Paseo 直接编译 TypeScript，不需要额外构建步骤。在仓库根目录执行：

```bash
pnpm install
pnpm run lint
pnpm run typecheck
pnpm --filter context-headroom pack --pack-destination "$PWD/dist"
```

产物是 `dist/context-headroom-<version>.tgz`。包内容由 `package.json` 的 `files` 白名单决定；`package.json` 保留 `private: true`，不发布到 npm。

## 开发

改 DSH 配置解析或阈值计算后先跑测试：

```bash
pnpm --filter context-headroom test
```

本地开发时从目录安装，改动后执行：

```bash
paseo plugin reload context-headroom
```

查看插件侧输出：

```bash
paseo plugin logs context-headroom
```

## 限制

- 只对 Claude Code 和 DSH provider 计算压缩阈值；Codex 等其他 provider 的阈值逻辑未知，插件不猜
- DSH 只读 profile 的 `cordis.patch.yml`，解析缩进 map/list、引号键和简单标量；`!!js` 会显示解析错误。flow style 保留为字符串，阈值字段本身写成 flow style 时会报类型错误，不影响其他字段
- DSH 的 DeepSeek 适配器默认输出预留按 0.2.3 记录为 256000；DSH 改默认值后需要同步插件。pi-ai 的 `defaultMaxTokens` 只用于补齐模型容量，不作为请求上限，插件不会拿它当输出预留
- DSH 的 `modelPolicies` 按 `provider/model` 精确匹配；ACP 的 JSON 模型 ID 会先解码，匹配不到时用全局配置
- Paseo 在自定义模型的首轮结束前可能不报告 context window；此时和 transcript 恢复路径都需要 settings 里的 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 才能计算阈值，并且窗口未知时阈值可能高于按模型窗口截断的值
- 不读 Paseo 的 `--settings` 内联 JSON
- 不监听 settings 文件变化；文件修改后在下一次 agent 更新时生效
- transcript 位于 `~/.claude/projects`；使用其他 `CLAUDE_CONFIG_DIR` 的 agent 读不到 transcript，退回 Paseo usage 口径
