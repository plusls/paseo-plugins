# client-bridge

Paseo 插件：在 daemon 插件和 Paseo 桌面客户端所在机器之间建立通用字节通道。daemon 插件把 `tcp`、`unix`、`pipe` 目标交给本插件，本插件通过桌面客户端上的 helper 连接目标，再把双端字节流交回调用方。主要目标是 WSL 里的 daemon 配 Windows 上的桌面客户端这类 daemon 和客户端不在同一台机器、但客户端本机有可用资源的场景。

ssh-agent 转发由独立的 [ssh-agent-bridge](../ssh-agent-bridge/README.md) 插件基于本插件实现，本插件本身不包含任何 ssh-agent 逻辑。

## 组成

- **插件 server**：跑在 daemon 上，维护已注册的桌面客户端，按最后一次用户交互选出活跃 client；没有交互记录时按最后订阅。插件加载时启动两个 listener：
  - 一个常驻 TCP listener，监听 `127.0.0.1` 的随机端口，供 helper 回连并对接字节流；
  - 一个本机 link service，监听 Unix socket 或 Windows 命名管道，供其他 daemon 插件发起连接。
- **插件 client**：跑在桌面客户端里，低频读取 helper 的 `ready.json`，调用 `/health` 确认可用后订阅到 daemon；每轮轮询同时检查该 host 的 host 代理，远程 host 在线而代理未启动时自动拉起；监听桌面端的焦点、指针、键盘、滚轮、触摸和可见性变化，节流上报用户交互。收到 tunnel 事件后读取该 host 的本地 host 代理 SOCKS5 端口，请求 helper 的 `/tunnel`，失败时通过 `client-link.fail` 回报。
- **client helper**：跑在桌面客户端所在机器上，是一个独立的 `client-helper.cjs`。它监听 `127.0.0.1`，连接本机的 `tcp`、`pipe`、`unix` 目标，并和 daemon 的常驻 listener 对接待转发的字节流。helper 不执行命令，也没有关闭接口。

## 使用前提

- Paseo 0.19.0 或更高版本
- 桌面客户端所在机器能找到 Paseo 或 Node，用来运行 helper；daemon 不需要额外安装 Node
- 桌面客户端所在的 Paseo home 与 helper 使用同一个 `PASEO_HOME`。默认都是 `~/.paseo`；设置了自定义 home 时，启动 helper 的终端也要设置相同的值
- daemon 的 tunnel listener 只在 `127.0.0.1` 上监听。daemon 与客户端在同一台机器，或 WSL2 使用 mirrored 网络这类 localhost 互通的环境，helper 直接连接即可。远程 daemon 需要桌面端为该 host 起一个本地 SOCKS5（host 代理），helper 通过它回连 daemon 宿主的 loopback。host 代理由插件自动启动，见下文“host 代理的自动启动”；自动启动不可用时，在该 host 的 workspace 里打开一次内置浏览器也能完成初始化

## 安装

从 GitHub 的 monorepo 子目录安装：

```bash
paseo plugin install github:plusls/paseo-plugins:plugins/client-bridge
```

本地开发时在仓库根目录执行：

```bash
paseo plugin install "$PWD/plugins/client-bridge"
```

使用 ssh-agent 转发时还需要安装 [ssh-agent-bridge](../ssh-agent-bridge/README.md)。

## 启动 helper

helper 不会随插件或 Paseo 自动启动。在**桌面客户端所在机器**打开终端，执行对应平台的一键命令。Windows 上 `start` 会自动在后台启动，关闭 PowerShell 窗口不会停止 helper；macOS/Linux 上 `start` 在前台运行，按 Ctrl+C 停止。

Windows PowerShell：

```powershell
irm https://raw.githubusercontent.com/plusls/paseo-plugins/main/plugins/client-bridge/bin/start-helper.ps1 | iex
```

Windows 上脚本会把 helper 的 stdout 和 stderr 写到 `<PASEO_HOME>\client-helper\helper-<时间>.out.log` 和 `helper-<时间>.err.log`，并在启动后打印这两个路径。

macOS / Linux：

```bash
curl -fsSL https://raw.githubusercontent.com/plusls/paseo-plugins/main/plugins/client-bridge/bin/start-helper.sh | sh
```

脚本只负责下载 `client-helper.cjs`、寻找 Paseo 或 Node、把动作交给 helper。生命周期逻辑全部在 helper 里：`start`、`status`、`stop`、`restart`。Windows 上 `start` 由脚本转给 helper 的 `background` 动作、`restart` 由 helper 自己转入后台运行；`status` 和 `stop` 仍在前台等待结果。

### 生命周期命令

Windows 上 `irm | iex` 只会执行默认的 `start`。其他动作把下载内容包成 scriptblock，再把动作作为参数传进去。`start` 通过 helper 的 `background` 动作转入后台执行，`restart` 整条交给 helper 的 `restart` 动作；`status` 和 `stop` 在前台执行：

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/plusls/paseo-plugins/main/plugins/client-bridge/bin/start-helper.ps1))) status
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/plusls/paseo-plugins/main/plugins/client-bridge/bin/start-helper.ps1))) stop
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/plusls/paseo-plugins/main/plugins/client-bridge/bin/start-helper.ps1))) restart
```

macOS / Linux 通过 `sh -s <action>` 传动作：

```bash
curl -fsSL https://raw.githubusercontent.com/plusls/paseo-plugins/main/plugins/client-bridge/bin/start-helper.sh | sh -s status
curl -fsSL https://raw.githubusercontent.com/plusls/paseo-plugins/main/plugins/client-bridge/bin/start-helper.sh | sh -s stop
curl -fsSL https://raw.githubusercontent.com/plusls/paseo-plugins/main/plugins/client-bridge/bin/start-helper.sh | sh -s restart
```

动作语义：

- `start`：默认动作。Windows 上由 helper 的 `background` 动作转入后台运行；macOS/Linux 上前台运行。已有实例对 `/health` 给出有效应答（校验方式见下面的 `stop`）时打印 `already running` 并退出，不会启动第二个；Windows 后台启动时这条消息在 `helper-<时间>.out.log` 里。没有得到有效应答时不信任记录里的 PID，把 `ready.json` 当作残留清理后继续启动。两个 `start` 同时执行时用 `ready/start.lock` 串行化，拿不到锁的进程不会写出第二份 `ready.json`。锁文件先创建、后写入 pid：读不出 pid 且刚修改过的锁说明另一个进程正处在这两步之间，后来的进程报“另一个 client-helper 正在启动”后退出；只有超过 5 秒仍然没有 pid 的锁才当作残留清理（等待时间见 `bin/client-helper.ts` 的 `LOCK_INIT_GRACE_MS`）。
- `status`：读取 `ready.json`，打印 `running`、`stopped` 或 `not responding`，以及 pid、端口、版本、启动时间和 helper 发现的 ssh-agent 目标。不打印 token。
- `stop`：先用 `ready.json` 里的 token 向记录的端口发一次 `/health`，请求头里带一个随机挑战；只有应答是 200、`ok` 为 true、PID 与记录一致，并且 `proof` 等于用 token 对挑战算出的 HMAC-SHA256 时，才向记录的 PID 发信号并等待退出，必要时强制结束。Bearer token 只证明调用方有 token，证明不了端口上应答的是谁；要求应答方用 token 对挑战给出 HMAC 之后，端口被别的服务复用时它就无法冒充 helper 让 `stop` 结束进程。没有得到有效应答时只清理 `ready.json`，不结束进程，避免 PID 被复用时错误地结束无关进程。版本低于 4 的旧 helper 不会回 `proof`，对它们沿用“200 + `ok` + PID”的判断（版本号见 `bin/client-helper.ts` 的 `PROOF_VERSION`）。Windows 上 `process.kill` 直接终止进程，残留的 `ready.json` 由 `stop` 清理。
- `restart`：在一个 helper 进程里先 `stop` 再按平台启动 `start`，Windows 上转入后台运行，macOS/Linux 上前台运行；`stop` 这一步失败时仍然继续启动。Windows 的启动脚本只调用 helper 一次：PowerShell 在控制台里调用 GUI 子系统的 `Paseo.exe` 不会等它退出，脚本如果分两次调用 `stop` 和 `background`，两个进程会并发，`background` 抢在 `stop` 之前看到还在运行的旧实例就按 `already running` 返回，结果只停不起。
- helper 在前台收到 SIGINT（Ctrl+C）、SIGTERM 或 SIGHUP（关闭终端）时，会先删除自己写的 `ready.json` 再退出；Windows 上关闭控制台窗口和 Ctrl+Break（SIGBREAK）也走同一个处理函数，信号注册见 `bin/client-helper.ts`。Windows 后台启动时关闭 PowerShell 窗口不会停止 helper，用 `stop` 停止。
- helper 按自己的工作目录解析相对的 `PASEO_HOME`。Windows 上 `background` 拉起后台子进程时会把解析好的绝对路径传给子进程，因为子进程的工作目录换成了 `<PASEO_HOME>/client-helper`，沿用原值会按新目录再解析一次、落到另一个 home。

下载失败时，平台脚本会继续使用 `<PASEO_HOME>/client-helper/client-helper.cjs` 的本地副本，并打印警告；只有本地也没有副本时才报错退出。

也可以把脚本保存下来直接运行，动作作为第一个参数：

```powershell
.\start-helper.ps1 status
.\start-helper.ps1 stop
```

```bash
sh start-helper.sh status
sh start-helper.sh restart
```

### 手动运行

helper 下载到 `<PASEO_HOME 或 ~/.paseo>/client-helper/client-helper.cjs`，也可以直接运行：

```bash
node ~/.paseo/client-helper/client-helper.cjs status
node ~/.paseo/client-helper/client-helper.cjs start
```

手动运行 `start` 仍是前台进程；需要后台运行时用上面的平台脚本。

Windows 上如果没有 `node`，可以用 Paseo 的 Electron 运行时：

```powershell
$env:ELECTRON_RUN_AS_NODE="1"
& "C:\完整路径\Paseo.exe" "$HOME\.paseo\client-helper\client-helper.cjs" status
```

## 文件位置和窄链接

helper 的文件都在 Paseo home 下：

```text
<PASEO_HOME>/
  client-helper/
    client-helper.cjs
    id                    # 0600，稳定 helperId，首次启动生成
    ready/
      ready.json          # 0600，含 version/port/pid/token/helperId/startedAt 和 sshAgentTarget
      start.lock          # 只在启动窗口存在，先创建文件、再写入 pid，准备完成后删除
  desktop-attachments/
    client-helper -> <PASEO_HOME>/client-helper/ready
```

`desktop-attachments/client-helper` 是一个只指向 `ready/` 的目录链接。Paseo 桌面客户端的私有桥 `read_file_base64` 只允许读取 `<paseo home>/desktop-attachments` 下的文件，插件和适配插件通过这个链接读取 `ready.json`。链接把可读范围限制在 `ready/`，不会暴露 helper 的其他文件。

- Windows 使用 junction（`fs.symlinkSync(..., "junction")`）。目录 junction 不需要 `SeCreateSymbolicLinkPrivilege`，普通用户也能创建。
- macOS / Linux 使用普通目录符号链接。
- 已存在的路径如果不是这个链接，或者链接指向别处，helper 会报错退出，不会自动删除或覆盖。

`ready.json` 里的 `sshAgentTarget` 是 helper 根据本机环境发现的 ssh-agent 目标，供 ssh-agent-bridge 这类适配插件读取；client-bridge 自己不会使用这个字段。`helperId` 是 helper 首次启动时生成并持久化的随机标识，不含用户信息；适配插件用它区分不同机器上的 helper。

当前实现依赖 Paseo 的路径检查只做字符串前缀匹配，不解析 realpath；如果 Paseo 以后收紧了路径校验，需要改成让 helper 直接把 ready 写到 `desktop-attachments`，或提供手动配置入口。

## link service

daemon 插件通过本机 link service 请求通道。server 在插件加载时创建它，路径由 Paseo home 决定：

- Unix：`<PASEO_HOME>/client-bridge/link.sock`，权限 0600，目录 0700
- Windows：`\\.\pipe\paseo-client-bridge-link-<home 哈希>`
- home 路径太长、超过 `sun_path` 限制时，退到 `<tmpdir>/paseo-<uid>/client-bridge-link-<home 哈希>.sock`

协议很短：

1. 调用方连接 socket，写入 4 字节大端长度和 JSON 请求，请求体上限 4 KiB。tunnel 请求是 `{ target, requestedBy, clientId? }`；查询活跃 client 是 `{ query: "active-client" }`。
2. 查询请求立即返回 1 字节 `1`、2 字节大端长度和 JSON `{ activeClientId: string | null }`，然后关闭连接。失败时与 tunnel 一样返回 1 字节 `0`、2 字节长度和错误文本。
3. tunnel 请求先校验 target，调用内部 `connect()`，等待 helper 配对。
4. tunnel 成功时 server 写回 1 字节 `1`，之后双向转发原始字节；失败时写回 1 字节 `0`、2 字节大端长度和 UTF-8 错误文本，然后关闭。

`clientId` 是目标上报方的 helperId；带上它时只使用该 helper 的通道，不带时使用当前活跃 client。活跃 client 按最后一次用户交互选择，没有交互记录时按最后订阅。`requestedBy` 只用于审计和面板展示，不参与权限判断。

调用方在配对完成前断开时，server 会取消这次 tunnel；配对完成后调用方只半关闭写端时，通道继续保留，回复仍然可以传回去。查询响应和错误应答是这条连接上唯一的内容，写完就由 server 彻底关闭连接，不等调用方先关。

同一路径属于先启动的实例。Unix 上插件加载时先探测这个 socket：能连上，说明已经有另一个 daemon 的 link service 在监听，后启动的实例启动失败（`ready` 拒绝，错误是 `<路径> 上已经有另一个 daemon 的 link service 在监听`），既不删文件也不抢占，先启动的实例照常服务；连不上但文件还在（`ECONNREFUSED`），说明它上次是异常退出留下的，清掉后再监听。Paseo 允许用不同的 `--id` 把同一目录装两次，两个安装共用 PASEO_HOME 和这个 socket，这种情况由先启动的实例提供服务。Windows 命名管道上不做这一步探测。

link service 的 socket 目录要求是当前用户拥有的 0700 真实目录，符号链接会被拒绝；Windows 使用命名管道的默认访问控制。安全模型假定 Paseo 插件可信，其他 OS 用户和网页不可信。

## 工作原理

1. helper 启动后监听 `127.0.0.1` 的随机端口，生成 32 字节随机 token，把端口、PID、token、启动时间和本机 ssh-agent 目标原子写入 `ready.json`。
2. 桌面客户端插件低频读取 `ready.json`，用 token 调用 `/health`，成功后以 helper 的 `helperId` 作为 `clientId` 订阅 `client-link.tunnel`，注册为 daemon 上的 client。同一台机器的每个 Paseo 窗口都加载一份插件 client，它们用同一个 `helperId` 订阅，在 daemon 上只算一个 client：tunnel 请求交给最后订阅的窗口，还没配对的请求在这个窗口断开时失败；状态变化推给这个 `helperId` 的全部窗口，当前窗口断开后由还在线的窗口接替，全部断开才释放这个 client。桌面端监听焦点、指针、键盘、滚轮、触摸和可见性变化，节流上报用户交互；daemon 按最后一次交互选择活跃 client，没有交互记录时按最后订阅。
3. 插件加载时就在 `127.0.0.1` 上启动常驻 TCP listener。daemon 插件通过 link service 请求目标时，本插件为这次转发生成一次性 ticket 和 32 字节 ack，把 `{ requestId, target, requestedBy, port, ticket, ack }` 推给对应的 client。
4. 桌面客户端把同一份信息 POST 到 helper 的 `/tunnel`，并带上桌面端为该 host 维护的本地 SOCKS5 端口（如果存在）。helper 先连接目标，再连接 daemon：有 SOCKS5 端口时先连本机代理，用 `CONNECT 127.0.0.1:<port>` 让代理在 daemon 宿主侧打开 listener；没有时直接连 `127.0.0.1:<port>`。连接建立后写出 ticket，daemon 按 ticket 找到请求后写回 ack。
5. helper 用 `timingSafeEqual` 校验 ack，确认对端确实是 daemon 且目标仍然存活后，向 daemon 写 1 字节确认。daemon 收到确认才把通道交给调用方，避免目标在握手窗口断开时调用方拿到一条已经失效的通道。校验失败或确认前断开都返回错误并清理；配对前有超时。

`requestedBy` 只用于审计和面板展示，不参与权限判断。

### host 代理的自动启动

host 代理是 Paseo 桌面端为远程 host 维护的本机 SOCKS5：Electron main process 监听 `127.0.0.1` 的随机端口，把进来的连接经 relay、directTcp 或 remoteSsh 连接送到 daemon 宿主机，再从那里访问目标地址。它在 Paseo 退出时由桌面端统一释放，host 从 host 列表移除时也会释放：打开过内置浏览器的 host 由 Paseo 释放，其余由插件释放（见下文）。关掉内置浏览器 tab 不会释放。

启动它需要的连接参数（Paseo 里叫 `HostTransportSpec`）只存在于桌面端 renderer 的 host runtime store 里，插件 API 拿不到，所以插件直接从 renderer 的内部状态里读。0.19.0 起，单跳连接的 target 是 host 连接 URI 字符串（`tcp://`、`ssh://`、`relay://`），插件按 Paseo 的规则从连接的字段重新序列化，规则移植自 `packages/app/src/types/host-connection.ts` 的 `hostConnectionUri` 和 `packages/protocol/src` 下的 `daemon-endpoints.ts`、`ssh-transport.ts`、`host-target.ts`；多跳路由的 target 是 `{ via, serverId, originPassword? }` 对象，本插件按不支持处理。插件 client 每轮轮询（间隔见 `plugins/client-bridge/client/controller.ts` 的 `POLL_MS`）调用 `plugins/client-bridge/client/host-proxy.ts` 的 `maintainHostProxy`：

- 读取 `globalThis.__paseoHostRuntimeStore` 上的 store，取这个 host 保存的连接和当前活跃连接。判定规则参考 Paseo 自己的 `classifyHostBrowserRouting`，但这里只覆盖单跳连接：本机 host（directSocket、directPipe 或 endpoint 是 loopback 的 directTcp）不需要代理；多跳路由的 host 不支持；host 不在线时等下一轮；其余情况用活跃连接拼出 target。Paseo 还要求 daemon 声明 `features.networkTunnel`（0.18.0 起才有），本插件本身就要求 Paseo 0.19.0 以上，这一条不单独检查
- 判定为远程 host 时，下面几种情况调用 `paseoDesktop.browser.ensureHostProxy({ serverId, target })`，其余时候只查询状态并返回已有的端口：
  - 本插件实例第一次见到这个远程 host。主进程里的条目可能是上一个插件实例（reload、停用后重新启用）留下的，里面的 target 不一定还是现在选中的连接，所以每个实例第一次判定为远程 host 的那一轮都要把当前 target 交给主进程同步一次。这一轮不带 `forceReconnect`，target 没变时主进程什么都不做
  - 活跃连接的 target 变了，也就是用户在 Paseo 里换了连接。切换连接时 Paseo 会短暂经过 `connecting`，一轮轮询的间隔比这一段长得多，可能完全跳过它，所以 target 的变化单独和上一轮记下的 target 比较。主进程发现 target 不同，会关闭旧 tunnel 并按新 target 重连。target 变了、tunnel 还没就绪而 host 又正好恢复上线时，这一轮同时满足下一条
  - host 从非 online 回到 online，且 tunnel 的状态不是 `ready`。这一轮带 `forceReconnect: true` 立即重建，这是唯一带 `forceReconnect` 的情况。tunnel 已是 `ready` 时不动它：打开过内置浏览器的 host 在上线那一刻已经被 Paseo 自己的恢复逻辑强制重连过，轮询晚到的这一轮再来一次，会把刚恢复的 tunnel 和上面的流再断一次；真正的半开 tunnel 由 Paseo 的 mux 心跳在超时后关闭并转为 `reconnecting`，下次 SOCKS5 使用时按需重连
  - 代理还没启动，或状态是 `error`

轮询看不到 host 被移除的那一刻：Paseo 移除 host 时会卸载这个 host 的会话，随即停掉插件 client，轮询也跟着结束。释放因此放在插件退出时：`plugins/client-bridge/index.client.tsx` 的清理函数调用 `releaseHostProxyIfHostGone`，发现 host 已经不在桌面端 host 列表里，就调用 `paseoDesktop.browser.releaseHostProxy` 释放主进程里的条目。Paseo 自己只释放经它的浏览器入口启动的 host，插件直接调 preload 创建的条目不在其中。

host 还在列表里时，清理函数不释放。插件 reload、停用或卸载都会走到这里，而打开过内置浏览器的 host 的代理可能正被 Paseo 自己的浏览器使用；留着它，reload 后的新实例也能直接复用，不用重建 tunnel。代价是：只由插件启动的代理，如果之后插件被卸载而 host 一直留着，要等 Paseo 退出才释放。

`ensureHostProxy` 以 serverId 为键，Paseo 自己的浏览器 tab 和本插件走的是同一个入口，谁先调用都只有一个 SOCKS5 listener。本实例同步过 target 之后，代理已存在且 target 没变时只查询状态，不会重复启动，也不会重建已有的 tunnel；每个实例的第一个远程轮次会多调用一次 `ensureHostProxy`，target 没变时这一次调用不改动任何东西。

检查和 helper 的轮询相互独立。`ensureHostProxy` 要等主进程把 tunnel 建好才返回，申请 ticket 和连接远端各有超时，所以 client 插件不等它，helper 的健康检查和订阅不会被拖慢；同一时间只跑一个检查，上一轮没结束时跳过本轮，插件停止后才返回的结果直接丢弃。插件停止时还在等状态查询的检查会被中止：等到查询返回、正要调用 `ensureHostProxy` 时发现中止信号就放弃本轮，不会在退出清理释放代理之后又把它建出来。已经发出的 `ensureHostProxy` 不会被中止，它和退出清理发出的释放走同一条 IPC 通道，主进程按到达顺序处理，先建出来的条目随即被释放。

自动检查最近一轮判定为 `not-needed`（host 切到了本机连接）时，client 插件转发 tunnel 不再把残留的旧 SOCKS5 端口交给 helper，helper 直接连 daemon 的 loopback。

`globalThis.__paseoHostRuntimeStore` 和 `paseoDesktop.browser` 上的 `ensureHostProxy`、`releaseHostProxy`、`getHostProxyStatus` 都是 Paseo 的内部结构，不属于插件 API。target 的形状也在其中：0.18 是 `{ type, ... }` 对象，0.19.0 起单跳连接改成了 host 连接 URI，插件已按新格式同步。Paseo 再改这些结构时自动启动会失效：store 或桥的形状不对时 `maintainHostProxy` 返回 `unsupported` 或 `waiting`，target 格式变化导致主进程的 IPC 校验拒绝时返回 `error`。面板都会显示原因并保留手动入口，即在该 host 的 workspace 里打开一次内置浏览器。

## 安全边界

Paseo 插件本身是可信的。helper 防的是其他 OS 用户、网页和误连：

- HTTP 只监听 `127.0.0.1`，请求必须带 `Authorization: Bearer <token>`，token 用 `timingSafeEqual` 比较
- `/health` 支持挑战应答：命令行动作（`start`、`status`、`stop`、`restart`、`background`）在请求头 `x-paseo-helper-challenge` 里带一个随机挑战，应答里的 `proof` 是 helper 用 token 对挑战算出的 HMAC-SHA256，校验通过才算有效应答。不知道 token 的服务算不出 `proof`，`stop` 也就不会按它的应答结束 PID
- 校验 `Host`，只接受 `127.0.0.1:<port>` 和 `localhost:<port>`
- `Origin` 只放行 `paseo://app` 和 `http://localhost:*`、`http://127.0.0.1:*`；CORS 只回显放行的 Origin
- 请求体有大小限制，只提供 `/health` 和 `/tunnel`，没有命令执行、文件读取或关闭接口
- helper 只连接可信插件给它的 raw target，不做路径白名单
- link service 只接受本机同用户连接，请求体有大小限制，socket 目录拒绝符号链接

接受的边界：同一用户的其他进程可以读取 `ready.json` 里的 token，也可以连接 link service。token 不进入日志、审计事件或面板；面板只显示 helper 状态、client 注册和 tunnel 记录。helper 使用桌面端 host 代理的本地 SOCKS5 回连 daemon，该代理只接受与桌面应用同一用户的进程，因此 helper 必须和桌面应用运行在同一用户下。

Windows 上的文件权限是另一回事：Node 的 `chmod` 在 Windows 上不改变 ACL，`client-helper`、`ready` 目录和 `ready.json` 的权限都继承自 `<PASEO_HOME>`。默认的 `%USERPROFILE%\.paseo` 只对当前用户、SYSTEM 和 Administrators 开放，继承下来没有问题；如果把 `PASEO_HOME` 指到 `C:\` 根目录、`ProgramData` 这类本机其他用户可读的位置，其他用户就能读到 `ready.json` 里的 token，也就能冒充调用方访问 helper。helper 不检查也不修正 `PASEO_HOME` 的 ACL，选用自定义 home 时要自己保证目录只对当前用户开放。

host 代理由插件自动启动，读取的是同一 renderer 里的内部状态，不引入新的凭据或跨用户通道；Paseo 对 SOCKS5 客户端的同用户校验不受影响。

## 面板

安装插件后，在 Paseo 的 workspace 面板里打开 `Client Bridge`。面板分成两部分：

本机 helper：

- helper 是否就绪、端口、PID、版本、启动时间、`helperId`
- 该 host 的本地 host 代理状态和 SOCKS5 端口，以及每轮自动检查的结论；代理不可用（没有端口或状态是 `error`）且不是本机直连时，提供“手动初始化：打开一次内置浏览器”作为入口
- 带“复制命令”按钮的命令框，内容是当前平台的 helper `restart` 命令，即本 README“启动 helper”一节里对应平台的那条 `restart` 命令。helper 没有运行、版本不匹配或需要更新 helper 时，把它复制到桌面客户端所在机器执行。这一项只在桌面客户端里出现：网页客户端拿不到桌面端私有桥，打开面板时没有命令框。在桌面客户端里命令始终显示，helper 已就绪时它就是重启和更新 helper 的入口

daemon 端：

- link service 的 socket 路径、本机 helper 是否已注册为 client
- 当前活跃 client，以及活跃 client 的选择依据
- 所有已注册 client，标记本机和活跃项，显示注册时间和最后交互时间
- daemon 插件发起的 tunnel 审计：`requestedBy` 是发起方 daemon 插件，`clientId` 是实际执行 tunnel 的 helper，另有目标、时间、结果和错误

## 相关插件

- [ssh-agent-bridge](../ssh-agent-bridge/README.md)：监听 daemon 本机的 ssh-agent 假 socket，通过本插件的 link service 转发到桌面客户端所在机器的 ssh-agent。
