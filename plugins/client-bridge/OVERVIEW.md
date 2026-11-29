# client-bridge

在 daemon 插件和 Paseo 桌面客户端所在机器之间建立通用字节通道。daemon 插件给出 `tcp`、`unix` 或 `pipe` 目标，本插件通过桌面客户端上的 helper 连接该目标，再把双端字节流交回调用方。

## 做什么

- daemon 侧提供本机 link service：其他 daemon 插件连接它，按 raw target 请求一条到客户端机器资源的通道
- 插件 server 在 `127.0.0.1` 上常驻 TCP listener，每次转发生成一次性 ticket 和 32 字节 ack，和 helper 完成双向认证后原样转发字节
- 桌面客户端侧的 helper 独立运行，监听 `127.0.0.1`，凭 `ready.json` 里的随机 token 鉴权，按插件给的 target 连接并转发
- workspace 面板分成“本机 helper”和“daemon 端”两部分：前者显示 helper 状态、host 代理和启动命令，后者显示 link service、活跃 client、已注册 client 和 daemon 插件发起的 tunnel 审计

## 工作方式

helper 把端口、PID、token、稳定 helperId 和本机 ssh-agent 目标写进 `<PASEO_HOME>/client-helper/ready/ready.json`。桌面客户端通过 `<PASEO_HOME>/desktop-attachments/client-helper` 这个窄目录链接读取它，确认 `/health` 后以 helperId 作为 clientId 订阅 daemon。桌面端监听焦点、指针、键盘、滚轮、触摸和可见性变化，节流上报用户交互；daemon 按最后一次交互选择活跃 client，没有交互记录时按最后订阅。daemon 插件连接 `<PASEO_HOME>/client-bridge/link.sock`，写入 `{ target, requestedBy, clientId? }`，也可以写入 `{ query: "active-client" }` 查询当前活跃 client；插件 server 为 tunnel 生成 ticket 和 ack，推给对应 client，helper 再回连 daemon listener、校验 ack、确认目标存活。

回连 daemon 时，桌面客户端会读取 Paseo 为远程 host 维护的本地 SOCKS5，把 `socksPort` 一起交给 helper；helper 通过它 `CONNECT` daemon 宿主的 `127.0.0.1:<listener port>`。同机或 WSL2 mirrored 等 localhost 互通环境没有这个代理，helper 直接连接。远程 host 需要先在 workspace 里打开一次内置浏览器初始化 host 代理，面板会显示状态并提供入口。

`ready.json` 里的 `sshAgentTarget` 只是 helper 发现的本机 ssh-agent 目标，client-bridge 自己不使用；ssh-agent 转发在独立插件 [ssh-agent-bridge](../ssh-agent-bridge/OVERVIEW.md) 中实现。

helper 不随插件自动启动，需要用户执行一键脚本。Windows 上 `start` 和 `restart` 由 helper 的 `background` 动作转入后台运行，关闭 PowerShell 窗口不会停止 helper；macOS/Linux 上仍在前台运行，按 Ctrl+C 停止。脚本支持 `start`、`status`、`stop`、`restart`。

## 使用前提

- Paseo 0.18.0 或更高版本
- 桌面客户端所在机器能找到 Paseo 或 Node，用来运行 helper
- 自定义 `PASEO_HOME` 时，桌面应用和 helper 必须使用同一个值
- daemon 与桌面客户端必须能互通；同机或 WSL2 mirrored 等 localhost 互通环境直接连接，远程 host 需要 Paseo 桌面端已初始化 host 代理（打开过内置浏览器）

## 安全边界

helper 只监听 `127.0.0.1`，校验 Bearer token、`Host` 和 `Origin`，只连接插件给的 raw target，不执行命令，不提供关闭接口。link service 只接受本机同用户连接，socket 目录拒绝符号链接。token 不进入日志、审计事件或面板。同用户的其他进程可以读取 `ready.json` 里的 token，也可以连接 link service，这是当前接受的边界；安全模型假定 Paseo 插件可信。

## 限制

- 只在 Paseo 桌面客户端里工作
- daemon 与桌面客户端必须能互通；远程 host 需要 Paseo 桌面端已初始化 host 代理（打开过内置浏览器），helper 经本地 SOCKS5 回连 daemon
- 同一 daemon 可以注册多个 helper；不带 clientId 的请求交给按最后交互选出的活跃 client，没有交互记录时交给最后订阅的 client，带 clientId 的请求只交给对应 helper
- 本插件只提供通道原语，不包含具体适配。ssh-agent 适配见 ssh-agent-bridge；Playwright 和 VS Code 适配不在本轮范围内
- 依赖 Paseo 桌面客户端的私有桥命令 `desktop_daemon_status`、`read_file_base64` 和 `browser.getHostProxyStatus`，Paseo 升级后需要复核
