# ssh-agent-bridge

把 daemon 上 agent 的 ssh-agent 请求转发到 Paseo 桌面客户端所在机器的 ssh-agent，实际字节通道由 client-bridge 提供。

## 做什么

- daemon 侧在 Paseo home 下监听一个 ssh-agent 假 socket
- 通过 `agent.open.before` hook 给没有设置 `SSH_AUTH_SOCK` 的 agent 注入这个假 socket
- 桌面客户端侧从 helper 的 `ready.json` 读取 `sshAgentTarget`，订阅给 daemon
- ssh 客户端连接假 socket 时，经 client-bridge 的 link service 转发到桌面客户端所在机器的 ssh-agent；失败时回退到 daemon 本机 ssh-agent

## 工作方式

daemon 的插件 server 创建假 socket 和一个目标追踪器。桌面客户端插件低频读取 `<PASEO_HOME>/desktop-attachments/client-helper/ready.json`（间隔见 `plugins/ssh-agent-bridge/client/controller.ts`），拿到 helper 的 `helperId` 和发现的 `sshAgentTarget` 后订阅 `ssh-agent-bridge.target`。ssh 客户端连入时，server 带上目标上报方的 `helperId`，向 `<PASEO_HOME>/client-bridge/link.sock` 请求这个目标；client-bridge 只使用该 helper 的通道，完成配对后把双端字节流交给本插件，本插件直接用 `pipe` 对接，不解析 ssh-agent 协议。

没有活跃目标或链路失败时，回退到 daemon 进程自己的 `SSH_AUTH_SOCK`；两者都没有时返回 `SSH_AGENT_FAILURE`。

## 使用前提

- Paseo 0.18.0 或更高版本
- 已安装 client-bridge，且桌面客户端所在机器的 helper 正在运行
- daemon 与桌面客户端必须 localhost 互通

## 安全边界

假 socket 只在本机，Unix 权限 0600，目录 0700 且拒绝符号链接。目标由可信的 Paseo 客户端上报，不做额外白名单。helper 的鉴权和 link service 的访问控制由 client-bridge 负责。

## 限制

- 只在 Paseo 桌面客户端里工作
- 注入只影响插件加载后新启动的 agent
- 同一 daemon 同时只有一个活跃目标，最后上报的 helper 生效
- 依赖 client-bridge 的 link service 协议，两个插件需要一起升级
