# ssh-agent-bridge

Paseo 插件：把 daemon 上 agent 的 ssh-agent 请求转发到 Paseo 桌面客户端所在机器的 ssh-agent。目标是 WSL daemon 配 Windows 桌面客户端这类 daemon 和客户端不在同一台机器、但客户端本机有可用 ssh-agent 的场景。

本插件依赖 [client-bridge](../client-bridge/README.md) 提供实际字节通道，自己只做 ssh-agent 适配：在本机监听一个假 socket，把它接进 `client-bridge` 的 link service。

## 依赖

- Paseo 0.18.0 或更高版本
- 已安装 client-bridge，并且桌面客户端所在机器的 helper 正在运行。client-bridge 要求 Paseo 0.19.0 以上，因此两个插件一起使用时需要 0.19.0 以上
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
2. 插件通过 `agent.open.before` 和 `terminal.create.before` hook 给 agent 和终端注入 `SSH_AUTH_SOCK`，只在请求的 `env` 覆盖里没有显式写出 `SSH_AUTH_SOCK` 时注入；写成空字符串表示有意置空，同样不覆盖。listener 没启动成功时不注入。terminal hook 覆盖应用里的新终端和终端 profile、CLI/SDK/插件创建的终端、agent 用 Paseo 工具打开的终端，以及 `paseo.json` 脚本、服务和 worktree 终端。
3. 桌面客户端上，插件 client 低频读取 helper 的 `ready.json`（轮询间隔见 `plugins/ssh-agent-bridge/client/controller.ts`），读到后带着里面的 token 请求 helper 的 `/health`，应答 200、`ok` 为 true 且 pid 与记录一致才认为 helper 在运行（见 `plugins/ssh-agent-bridge/client/helper-health.ts`）。helper 被强杀后留下的 `ready.json` 不会被当成运行中，设置页也不会把它显示为运行中。确认之后订阅 `ssh-agent-bridge.target`，把上报方 ID 和发现的 `sshAgentTarget` 一起告诉 daemon，目标可以是 null。只有 helper 未运行、不再应答 `/health` 或读不到 ready 时才释放订阅。
4. daemon 侧按 `helperId` 保存订阅上报的目标，再合并设置里的覆盖值：没有覆盖记录或值为 null 时使用 helper 自动发现的目标。同一台机器的多个窗口用同一个 `helperId` 各自订阅，以最后订阅且仍在线的窗口上报的目标为准。ssh 客户端连接假 socket 时，插件 server 先通过 client-bridge 的 link service 查询当前按最后交互选出的活跃 client，再取该 client 合并后的目标，并带着它的 `helperId` 请求 tunnel。client-bridge 只把请求交给这个 helper 的通道，完成配对后本插件把 ssh 客户端和这条通道原样对接，不解析 ssh-agent 协议。
5. 没有活跃桌面 client、有效目标为空、link service 不可用或转发失败时，回退到 daemon 进程自己的 `SSH_AUTH_SOCK`。两者都没有时，按 ssh-agent 协议返回 `SSH_AGENT_FAILURE` 并关闭连接。

同一次 daemon 运行中，client-bridge 按最后一次用户交互选择活跃 client；本插件查询到这个 client 后使用它上报的目标。tunnel 只发给这个 helper，不会落到另一台机器。

等 link service 完成配对的超时（`plugins/ssh-agent-bridge/server/link-client.ts` 的 `LINK_TIMEOUT_MS`）比 client-bridge 等 helper 回连的超时（`plugins/client-bridge/server/link.ts` 的 `TUNNEL_TIMEOUT_MS`）长：helper 经 host 代理回连是慢路径，由 client-bridge 先判超时并把错误写回来，本插件要等到这个结果，不能先于它放弃。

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

同一路径属于先启动的实例。Unix 上插件 server 启动时先探测假 socket：能连上，说明同一目录已经被另一个实例（例如用不同的 `--id` 装了两次）监听，后启动的实例 listener 启动失败、不注入，也不删别人的 socket；连不上但文件还在，说明是上次异常退出留下的，清掉后再监听。Windows 命名管道上不做这一步探测。

## 面板

本插件没有独立面板。通道状态和审计记录显示在 client-bridge 的 `Client Bridge` 面板里，`requestedBy` 为 `ssh-agent`。

## 安全边界

- 假 socket 只在本机，Unix 权限 0600，目录 0700，目录必须是当前用户拥有的真实目录，符号链接会被拒绝；路径上已经有另一个实例在监听时，后启动的实例启动失败，不抢占（见“路径”）
- 目标由可信的 Paseo 客户端插件上报，本插件不做额外白名单
- 回退到 daemon 本机 ssh-agent 只发生在转发不可用时，不会把本机 agent 暴露给客户端
- 回退目标（daemon 进程自己的 `SSH_AUTH_SOCK`）和假 socket 是同一个文件时直接返回 `SSH_AGENT_FAILURE`。比较时除了路径还看 inode，所以符号链接、`..` 拼写、macOS 的 `/var` 与 `/private/var` 这类指向同一个文件的别名，也不会让回退连接连回本插件自己的 listener
- 回给客户端的失败应答写完就关闭连接，不等客户端先关
- 插件假定 Paseo 插件可信，其他 OS 用户、网页和其他进程不可信；client-bridge 负责 helper 的鉴权和 link service 的访问控制

## 限制

- 只在 Paseo 桌面客户端里工作
- 远程 daemon 通过 client-bridge 的 host 代理回连：该代理由 client-bridge 的 client 插件自动启动，细节见 [client-bridge README](../client-bridge/README.md) 的“host 代理的自动启动”；自动启动不可用时，需要在该 host 的 workspace 里手动打开一次内置浏览器。daemon 与客户端在同一台机器、localhost 互通时不需要代理
- 注入范围：声明了 `agent.open.before` 的插件被启动、停止或重新加载后，Paseo 会把已打开的会话标记为过期，每个会话在下一次空闲提示词前重新打开并重跑 hook，所以这些 agent 会话也会换上新的 `SSH_AUTH_SOCK`，正在运行的轮次不被打断（见 Paseo 插件文档 hooks 页 `agent.open.before` 一节的变更生效表）。终端只在创建时注入，包括应用里的新终端和终端 profile、CLI/SDK/插件创建的终端、agent 用 Paseo 工具打开的终端，以及 `paseo.json` 脚本、服务和 worktree 终端；已经存在的终端、其中的进程和其他不在上述会话里的进程保留原来的 `SSH_AUTH_SOCK`
- 同一 daemon 同时只有一个活跃目标，由 client-bridge 按最后交互选择活跃 client，再使用该 client 的 helper 上报的目标
- 依赖 client-bridge 的 link service 协议，两者需要一起升级
