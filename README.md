# paseo-plugins

Paseo 插件集合，使用 pnpm workspace 管理。每个插件仍然独立安装，可以只装其中一个。

## 插件

| 目录 | 说明 |
| --- | --- |
| [aio-quota](plugins/aio-quota/README.md) | 在侧边栏显示 AIO Coding Hub 的 Codex 额度 |
| [chat-find-from-view](plugins/chat-find-from-view/README.md) | 聊天内 Ctrl+F 从当前视口的第一条可见消息开始查找 |
| [client-bridge](plugins/client-bridge/README.md) | 在 daemon 插件和桌面客户端所在机器之间建立通用字节通道 |
| [ssh-agent-bridge](plugins/ssh-agent-bridge/README.md) | 经 client-bridge 把 daemon 的 ssh-agent 请求转发到桌面客户端所在机器 |
| [context-headroom](plugins/context-headroom/README.md) | 在 composer 显示当前 agent 的上下文余量 |
| [human-tokens](plugins/human-tokens/README.md) | 统计人类实际读到的 AI token、输入、回读和上下文切换 |
| [session-location](plugins/session-location/README.md) | 在 composer 显示当前 agent 会话所在的目录 |

## 安装

要求 Paseo 0.17.1 或更高版本，其中 `ssh-agent-bridge` 需要 0.18.0 或更高版本，`client-bridge` 需要 0.19.0 或更高版本；`ssh-agent-bridge` 依赖 `client-bridge`，两者一起使用时以 0.19.0 为准。以下命令以仓库已推送到 GitHub 为前提。从 monorepo 子目录安装：

```bash
paseo plugin install github:plusls/paseo-plugins:plugins/aio-quota
paseo plugin install github:plusls/paseo-plugins:plugins/chat-find-from-view
paseo plugin install github:plusls/paseo-plugins:plugins/client-bridge
paseo plugin install github:plusls/paseo-plugins:plugins/ssh-agent-bridge
paseo plugin install github:plusls/paseo-plugins:plugins/context-headroom
paseo plugin install github:plusls/paseo-plugins:plugins/human-tokens
paseo plugin install github:plusls/paseo-plugins:plugins/session-location
```

把 `plusls/paseo-plugins` 换成实际的 GitHub owner 和仓库名。Git 安装会克隆整个仓库，再使用 `:plugins/<name>` 指定的插件子目录。私有仓库需要 daemon 所在机器能访问该仓库。

本地开发时从目录安装，在仓库根目录执行：

```bash
paseo plugin install "$PWD/plugins/aio-quota"
paseo plugin install "$PWD/plugins/chat-find-from-view"
paseo plugin install "$PWD/plugins/client-bridge"
paseo plugin install "$PWD/plugins/ssh-agent-bridge"
paseo plugin install "$PWD/plugins/context-headroom"
paseo plugin install "$PWD/plugins/human-tokens"
paseo plugin install "$PWD/plugins/session-location"
```

同一 daemon 已安装同 ID 插件时先执行 `paseo plugin remove <id>`。移除目录插件只删除配置，不删除源码目录。

## 开发

需要 Node.js 22.13.0 或更高版本：`human-tokens` 的 daemon 代码使用 `node:sqlite`，它从 22.13.0 起不再需要 `--experimental-sqlite` 开关。CI 使用 Node 22。

在仓库根目录安装全部插件的开发依赖：

```bash
pnpm install
pnpm run lint
pnpm run typecheck
```

eslint 配置和 `tsconfig.json` 都在仓库根目录，统一检查所有插件。

打包单个插件：

```bash
pnpm --filter aio-quota pack --pack-destination "$PWD/dist"
pnpm --filter chat-find-from-view pack --pack-destination "$PWD/dist"
pnpm --filter client-bridge pack --pack-destination "$PWD/dist"
pnpm --filter ssh-agent-bridge pack --pack-destination "$PWD/dist"
pnpm --filter context-headroom pack --pack-destination "$PWD/dist"
pnpm --filter human-tokens pack --pack-destination "$PWD/dist"
pnpm --filter session-location pack --pack-destination "$PWD/dist"
```

产物在 `dist/<插件名>-<version>.tgz`。插件本身没有运行时依赖，Paseo 直接编译插件入口。`client-bridge` 的 helper 是独立脚本，修改 `plugins/client-bridge/bin/client-helper.ts` 后需要执行 `pnpm --filter client-bridge build:helper`，生成的 `client-helper.cjs` 会提交到仓库。

`client-bridge` 有本地测试，使用 Node 内置的 `node:test`；`ssh-agent-bridge` 也有自己的测试：

```bash
pnpm --filter client-bridge test
pnpm --filter ssh-agent-bridge test
```

`client-bridge` 的 `test` 会先执行 `build:helper`，重写已跟踪的 `plugins/client-bridge/bin/client-helper.cjs`。只跑测试时这个文件也会出现在 `git status` 里；本机 TypeScript 版本与提交时不同的话，还会留下内容差异。

## Git hook

仓库提供 `.githooks/pre-commit`，提交前运行全部插件的 lint 和 typecheck。克隆后执行一次：

```bash
pnpm run hooks:install
```

该命令把本地 `core.hooksPath` 指向 `.githooks`。hook 配置不会随仓库同步，每个克隆都需要执行一次。

## CI

`.github/workflows/ci.yml` 在 push 和 pull request 时运行 lint、typecheck、`client-bridge` 和 `ssh-agent-bridge` 的测试，并为每个插件生成 tgz 包。测试之后 CI 检查 `plugins/client-bridge/bin/client-helper.cjs` 已经提交，并且与测试时重新构建的结果一致。打包产物作为 workflow artifact 上传，保留 30 天。CI 不创建 release，也不发布到 npm。

## 目录结构

```text
paseo-plugins/
  plugins/
    aio-quota/
    chat-find-from-view/
    client-bridge/
    ssh-agent-bridge/
    context-headroom/
    human-tokens/
    session-location/
```

每个插件目录包含自己的 `paseo-plugin.json`、`package.json`、TypeScript 入口和 README；根目录只放 workspace、CI 和公共开发配置。
