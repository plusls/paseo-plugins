# context-headroom

在 Paseo composer 里显示当前 agent 的上下文余量。Claude Code 的数值口径与 statusline 一致，DSH 按 compaction-basic 口径计算。

## 做什么

- 每个 agent 在 composer 显示一个 pill，label 形如 `70% · 72k`
- popover 显示已用 / 压缩阈值、已用百分比、剩余 token、进度条、窗口长度、阈值来源、provider 和更新时间
- 超过压缩阈值时显示负的剩余差额，并明确提示「已超过压缩阈值」
- 没有可用数据时 label 显示「无数据」

## 工作方式

Paseo 的 agent usage 通过订阅推送，插件在 daemon 端计算快照：

- Claude provider 从最后一条主链 assistant transcript 的 input-only usage 得到 used，压缩刚结束时用 compact_boundary 的 `postTokens`，与 statusline 的 `total_input_tokens` 同源
- transcript 不存在或还没写入当前消息时，直接用 `contextWindowUsedTokens` 原始值，并标注包含输出；宁可少报余量，也不静默低估已用
- Paseo 重启或 agent 卸载后 `lastUsage` 会丢失，此时从 transcript 恢复 used；恢复需要 settings 里设置自动压缩窗口，transcript 也读不到时显示无数据
- 压缩阈值按 `floor(min(auto, contextWindowMaxTokens) * pct / 100)` 计算，`auto` 和 `pct` 来自 Claude settings，缺省时分别用 context window 和 95
- Paseo 还没报告 context window 时（自定义模型首轮），如果设置了自动压缩窗口就按它计算阈值，popover 把窗口标为未知、剩余量标为上界
- DSH provider 的 used 取 Paseo 的 `contextWindowUsedTokens`（DSH 的 `contextPressure`），阈值按 `floor(min(window * ratio, window - output - headroom))` 计算；`ratio`、`headroom` 和模型 `maxTokens` 从 `~/.dsh/profiles/<profile>/cordis.patch.yml` 读取，缺省时 `ratio`/`headroom` 用 DSH 默认值，DeepSeek 输出预留用适配器默认 256000，pi-ai 只认显式配置的 `maxTokens`
- 其他 provider 只展示 Paseo 原始窗口的 used / max，压缩阈值标注为未知

## 使用前提

- Paseo 0.17.1 或更高版本
- 使用 Claude Code provider 时，压缩阈值设置可以放在 `~/.claude/settings.json`、项目 `.claude/settings.json` 或 `.claude/settings.local.json` 的 `env` 中
- 使用 DSH provider 时，profile 的 `cordis.patch.yml` 必须能在 daemon 所在机器读到；native 默认读 `paseo`，可用 `DSH_PASEO_PROFILE` 覆盖；ACP 读 `acp`；`DSH_HOME` 可覆盖 `~/.dsh`

## 读取的数据和限制

插件只读取上述 settings 文件中的 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 和 `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`、Claude transcript 里的 usage 数字，以及 DSH profile 的压缩配置和模型窗口；不读取消息正文，不上传数据。

- settings 文件损坏或值非法时，popover 显示具体错误，不退回一个猜测的阈值
- 只对 Claude Code 和 DSH provider 计算压缩阈值，Codex 等其他 provider 不猜
- DSH 配置里出现 `!!js`、flow style 或插件不认识的 YAML 写法时显示解析错误，不退回猜测值
- DSH 的 DeepSeek 适配器默认输出预留按 0.2.3 记录为 256000；DSH 改默认值后需要同步。pi-ai 的 `defaultMaxTokens` 不作为请求上限
- 不监听 settings 文件变化，修改后在下一次 agent 更新时生效
- transcript 读不到时退回 Paseo usage；退回原始值时 popover 会标注已用 token 包含输出
