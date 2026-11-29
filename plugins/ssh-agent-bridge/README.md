# ssh-agent-bridge

Paseo 插件：把 daemon 上 agent 的 ssh-agent 请求转发到 Paseo 桌面客户端所在机器的 ssh-agent。目标是 WSL daemon 配 Windows 桌面客户端这类 daemon 和客户端不在同一台机器、但客户端本机有可用 ssh-agent 的场景。

本插件依赖 [client-bridge](../client-bridge/README.md) 提供实际字节通道，自己只做 ssh-agent 适配：在本机监听一个假 socket，把它接进 `client-bridge` 的 link service。

## 依赖

- Paseo 0.18.0 或更高版本
- 已安装 client-bridge，并且桌面客户端所在机器的 helper 正在运行
- 桌面客户端所在机器能找到 ssh-agent：
  - macOS / Linux：`SSH_AUTH_SOCK` 指向的 socket
  - Windows：`SSH_AUTH_SOCK` 指向的命名管道，未设置时使用 OpenSSH 默认的 `\\.\pipe\openssh-ssh-agent`

## 安装

```bash
paseo plugin install github:plusls/paseo-plugins:plugins/ssh-agent-bridge
```

本地开发时在仓库根目录执行：

```bash
paseo plugin install "$PWD/plugins/ssh-agent-bridge"
```

两个插件互相独立，安装顺序不限；但只有 client-bridge 的 helper 在运行时，ssh-agent 转发才真正生效。

## 工作方式

1. daemon 上，插件 server 在 Paseo home 下监听一个本机 Unix socket（Windows 上是命名管道），作为 ssh-agent 的替身。
2. 插件通过 `agent.open.before` hook 给新启动的 agent 注入 `SSH_AUTH_SOCK`，只在请求里没有 `SSH_AUTH_SOCK` 时注入；listener 没启动成功时不注入。
3. 桌面客户端上，插件 client 低频读取 helper 的 `ready.json`（轮询间隔见 `plugins/ssh-agent-bridge/client/controller.ts`），取出 helper 的 `helperId` 和发现的 `sshAgentTarget`，订阅 `ssh-agent-bridge.target`，把目标和上报方 ID 一起告诉 daemon。目标变化时重新订阅，helper 不可用时释放订阅。
4. ssh 客户端连接假 socket 时，插件 server 通过 client-bridge 的 link service 请求该目标，并带上上报方的 `helperId`。client-bridge 只把请求交给这个 helper 的通道，完成配对后本插件把 ssh 客户端和这条通道原样对接，不解析 ssh-agent 协议。
5. 没有活跃桌面 client、link service 不可用或转发失败时，回退到 daemon 进程自己的 `SSH_AUTH_SOCK`。两者都没有时，按 ssh-agent 协议返回 `SSH_AGENT_FAILURE` 并关闭连接。

同一次 daemon 运行中，多个 helper 都上报目标时，最后上报的 helper 生效；tunnel 只发给这个 helper，不会落到另一台机器。

## 路径

插件在 daemon 上的假 socket：

- Unix：`<PASEO_HOME>/ssh-agent-bridge/ssh-agent.sock`，权限 0600，目录 0700
- Windows：`\\.\pipe\paseo-ssh-agent-bridge-<home 哈希>`
- Paseo home 路径过长时，退到 `<tmpdir>/paseo-<uid>/ssh-agent-bridge-<home 哈希>.sock`

link service 的路径由 client-bridge 决定，本插件按同一规则计算；两边算法必须保持一致，改动时要同步。规则见 [client-bridge 的 link service 文档](../client-bridge/README.md#link-service)。

## 面板

本插件没有独立面板。通道状态和审计记录显示在 client-bridge 的 `Client Bridge` 面板里，`requestedBy` 为 `ssh-agent`。

## 安全边界

- 假 socket 只在本机，Unix 权限 0600，目录 0700，目录必须是当前用户拥有的真实目录，符号链接会被拒绝
- 目标由可信的 Paseo 客户端插件上报，本插件不做额外白名单
- 回退到 daemon 本机 ssh-agent 只发生在转发不可用时，不会把本机 agent 暴露给客户端
- 插件假定 Paseo 插件可信，其他 OS 用户、网页和其他进程不可信；client-bridge 负责 helper 的鉴权和 link service 的访问控制

## 限制

- 只在 Paseo 桌面客户端里工作
- daemon 与桌面客户端必须 localhost 互通；远程 daemon 需要额外中继，当前未实现
- 注入只影响插件加载后新启动的 agent；已经在运行的 agent 保留原来的 `SSH_AUTH_SOCK`
- 同一 daemon 同时只有一个活跃目标，最后上报的 helper 生效
- 依赖 client-bridge 的 link service 协议，两者需要一起升级
