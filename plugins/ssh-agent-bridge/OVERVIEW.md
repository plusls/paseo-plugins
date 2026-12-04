# ssh-agent-bridge

把 daemon 上 agent 和终端的 ssh-agent 请求转发到 Paseo 桌面客户端所在机器的 ssh-agent，实际字节通道由 client-bridge 提供。

## 做什么

- daemon 侧在 Paseo home 下监听一个 ssh-agent 假 socket
- 通过 `agent.open.before` 和 `terminal.create.before` hook 给 `env` 覆盖里没有显式写出 `SSH_AUTH_SOCK` 的 agent 和终端注入这个假 socket；写成空字符串表示有意置空，同样不覆盖
- 桌面客户端侧从 helper 的 `ready.json` 读取 `helperId` 和自动发现的 `sshAgentTarget`，先向 helper 的 `/health` 确认它还在应答（helper 被强杀后留下的 `ready.json` 不算），再订阅给 daemon；目标为空也订阅
- daemon 侧按 `helperId` 合并设置里的强制覆盖值
- ssh 客户端连接假 socket 时，先向 client-bridge 查询按最后交互选出的活跃 client，再经 link service 转发到该 client 合并后的目标；失败或没有有效目标时回退到 daemon 本机 ssh-agent

## 工作方式

daemon 的插件 server 创建假 socket 和一个目标追踪器，并把 `ssh-agent-bridge` 的设置缓存在内存里。桌面客户端插件低频读取 `<PASEO_HOME>/desktop-attachments/client-helper/ready.json`（间隔见 `plugins/ssh-agent-bridge/client/controller.ts`），拿到 helper 的 `helperId` 并用 `ready.json` 里的 token 向 helper 的 `/health` 确认它还在应答后，订阅 `ssh-agent-bridge.target`，目标可以是 null；只有 helper 不可用（读不到 ready 或不再应答）时才释放订阅。设置页按 `helperId` 保存强制覆盖值，null 表示自动。ssh 客户端连入时，server 先查询 client-bridge 当前按最后交互选出的活跃 client，再合并该 client 的覆盖值和 helper 上报的目标，带上这个 `helperId` 向 `<PASEO_HOME>/client-bridge/link.sock` 请求 tunnel；client-bridge 只使用该 helper 的通道，完成配对后把双端字节流交给本插件，本插件直接用 `pipe` 对接，不解析 ssh-agent 协议。

查询不到活跃 client、有效目标为空、link service 不可用或链路失败时，回退到 daemon 进程自己的 `SSH_AUTH_SOCK`；两者都没有，或者回退目标与假 socket 是同一个文件（含符号链接等别名）时，返回 `SSH_AGENT_FAILURE`。

`terminal.create.before` 覆盖应用里的新终端和终端 profile、CLI/SDK/插件创建的终端、agent 用 Paseo 工具打开的终端，以及 `paseo.json` 脚本、服务和 worktree 终端，终端只在创建时注入。已经打开的 agent 会话会在 Paseo 重新打开它们时换上新的值：声明 `agent.open.before` 的插件被启动、停止或重新加载后，会话被标记为过期，每个会话在下一次空闲提示词前重新打开并重跑 hook。已经存在的终端和不在这些会话里的进程保留原来的 `SSH_AUTH_SOCK`。细节见 [README](README.md) 的“限制”。

## 使用前提

- Paseo 0.18.0 或更高版本
- 已安装 client-bridge，且桌面客户端所在机器的 helper 正在运行；client-bridge 要求 Paseo 0.19.0 以上，两个插件一起使用时需要 0.19.0 以上
- daemon 与桌面客户端必须能互通；同机或 localhost 互通时直连，远程 host 的 host 代理由 client-bridge 的 client 插件自动启动，自动启动不可用时需要手动打开一次内置浏览器，见 [client-bridge OVERVIEW](../client-bridge/OVERVIEW.md)

## 设置

`设置 → 插件 → ssh-agent-bridge` 的 `ssh-agent 目标` 页面显示 helper 状态、`helperId` 和自动发现的目标，可以按 `helperId` 强制覆盖目标或切回自动。路径在 Windows 上以 `\\.\pipe\` 开头的按命名管道，其余按 Unix socket；设置页不提供 TCP 输入，已有的 TCP 覆盖值可以显示并清除。

## 安全边界

假 socket 只在本机，Unix 权限 0600，目录 0700 且拒绝符号链接；已有其他实例在监听的路径不抢占。回退目标与假 socket 是同一个文件（含符号链接等别名）时不回退。目标由可信的 Paseo 客户端上报，本插件不做额外白名单。helper 的鉴权和 link service 的访问控制由 client-bridge 负责。

## 限制

- 只在 Paseo 桌面客户端里工作
- 新打开和重新打开的 agent 会话、新创建的终端会拿到假 socket，已经运行的进程保留原来的 `SSH_AUTH_SOCK`，细节见 [README](README.md) 的“限制”
- 同一 daemon 同时只有一个活跃目标，由 client-bridge 按最后交互选择活跃 client，再使用该 client 的 helper 上报的目标
- 依赖 client-bridge 的 link service 协议，两个插件需要一起升级
