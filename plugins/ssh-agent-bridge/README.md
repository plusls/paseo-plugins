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
2. 插件通过 `agent.open.before` 和 `terminal.create.before` hook 给新启动的 agent 和终端注入 `SSH_AUTH_SOCK`，只在请求里没有 `SSH_AUTH_SOCK` 时注入；listener 没启动成功时不注入。terminal hook 覆盖应用里的新终端和终端 profile、CLI/SDK/插件创建的终端、agent 用 Paseo 工具打开的终端，以及 `paseo.json` 脚本、服务和 worktree 终端。
3. 桌面客户端上，插件 client 低频读取 helper 的 `ready.json`（轮询间隔见 `plugins/ssh-agent-bridge/client/controller.ts`），只要读到 `helperId` 就订阅 `ssh-agent-bridge.target`，把上报方 ID 和发现的 `sshAgentTarget` 一起告诉 daemon；目标可以是 null。只有 helper 未运行或读不到 ready 时才释放订阅。
4. daemon 侧按 `helperId` 合并设置里的覆盖值：没有覆盖记录或值为 null 时使用 helper 自动发现的目标。ssh 客户端连接假 socket 时，插件 server 先通过 client-bridge 的 link service 查询当前按最后交互选出的活跃 client，再取该 client 合并后的目标，并带着它的 `helperId` 请求 tunnel。client-bridge 只把请求交给这个 helper 的通道，完成配对后本插件把 ssh 客户端和这条通道原样对接，不解析 ssh-agent 协议。
5. 没有活跃桌面 client、有效目标为空、link service 不可用或转发失败时，回退到 daemon 进程自己的 `SSH_AUTH_SOCK`。两者都没有时，按 ssh-agent 协议返回 `SSH_AGENT_FAILURE` 并关闭连接。

同一次 daemon 运行中，client-bridge 按最后一次用户交互选择活跃 client；本插件查询到这个 client 后使用它上报的目标。tunnel 只发给这个 helper，不会落到另一台机器。

## 设置

在 Paseo 的 `设置 → 插件 → ssh-agent-bridge` 打开 `ssh-agent 目标` 页面：

- 显示当前客户端 helper 的运行状态、`helperId` 和自动发现的目标
- 打开“强制覆盖目标”后可以输入路径并保存。覆盖值按 `helperId` 保存在 host 设置里，只影响对应的 helper
- 关闭“强制覆盖目标”时写入 null，恢复使用 helper 自动发现的目标
- Windows 上以 `\\.\pipe\` 开头的路径按命名管道，其余按 Unix socket；其他平台一律按 Unix socket
- 页面低频轮询 helper 状态（间隔见 `plugins/ssh-agent-bridge/client/settings.tsx`），打开页面后才启动 helper 也能更新
- helper 未运行时页面提示先启动 helper，并禁用编辑
- 已有的 TCP 覆盖值会显示出来，可以切回自动清除；设置页不提供 TCP 输入

设置在 daemon 侧合并，修改后对新发起的 ssh 连接立即生效，不需要重启 agent 或终端。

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
- 远程 daemon 通过 client-bridge 的 host 代理回连：该代理由 client-bridge 的 client 插件自动启动，细节见 [client-bridge README](../client-bridge/README.md) 的“host 代理的自动启动”；自动启动不可用时，需要在该 host 的 workspace 里手动打开一次内置浏览器。daemon 与客户端在同一台机器、localhost 互通时不需要代理
- 注入只影响插件加载后新启动的 agent 和终端；已经在运行的进程保留原来的 `SSH_AUTH_SOCK`。终端包括应用里的新终端和终端 profile、CLI/SDK/插件创建的终端，以及 `paseo.json` 脚本、服务和 worktree 终端
- 同一 daemon 同时只有一个活跃目标，由 client-bridge 按最后交互选择活跃 client，再使用该 client 的 helper 上报的目标
- 依赖 client-bridge 的 link service 协议，两者需要一起升级
