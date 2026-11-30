import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { sshAgentTargetSubscription, type ClientTarget } from "../shared/target";

const POLL_MS = 5_000;

/** 由 index.client.tsx 注入桌面私有桥；controller 本身不依赖 react-native。 */
export interface SshAgentTargetEnvironment {
  desktopAvailable(): boolean;
  readTarget(): Promise<{ helperId: string; target: ClientTarget | null } | null>;
  /** 测试可以传更短的轮询间隔。 */
  pollMs?: number;
}

/**
 * 把桌面客户端读到的 ssh-agent 目标订阅到 daemon。只要读到 helperId 就订阅，target 为 null
 * 也订阅，因为 daemon 可能用设置里的覆盖值替换它；只有 helper 未运行或读不到 ready 时才
 * 释放订阅，让适配器回退到 daemon 本机的 SSH_AUTH_SOCK。
 */
export function startSshAgentTarget(
  client: PluginClientContext,
  env: SshAgentTargetEnvironment,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let polling = false;
  let rerun = false;
  const pollMs = env.pollMs ?? POLL_MS;

  interface ActiveSubscription {
    key: string;
    live: boolean;
    release(): void;
  }
  let subscription: ActiveSubscription | null = null;

  function releaseSubscription(): void {
    const current = subscription;
    subscription = null;
    if (!current) return;
    try {
      current.release();
    } catch {
      // 释放失败不影响后续重新订阅。
    }
  }

  async function ensureSubscription(
    helperId: string,
    target: ClientTarget | null,
  ): Promise<void> {
    // helperId 相同、目标相同就不重新订阅；helper 重启后 ID 不变，只有目标变化才换订阅。
    const key = `${helperId}|${JSON.stringify(target)}`;
    if (subscription?.key === key && subscription.live) return;
    releaseSubscription();

    let active: ActiveSubscription | null = null;
    let handle: PluginSubscriptionHandle;
    try {
      handle = client.subscribe(
        sshAgentTargetSubscription,
        { clientId: helperId, target },
        () => {
          // 事件只用于确认订阅已建立；目标变化通过重新订阅传递。
        },
        {
          onClosed: () => {
            if (stopped) return;
            // 旧订阅的关闭回调不能清掉同 key 的新订阅。
            if (!active || subscription !== active) return;
            subscription = null;
            // 建立失败的订阅也会先回调 onClosed、再让 handle.ready reject；那时由下面的 catch 收尾并等下一轮轮询，
            // 这里不能再 kick，否则订阅一直被拒绝时每一轮都会立刻重试，成了紧循环。
            if (active.live) kick();
          },
        },
      );
    } catch {
      return;
    }

    active = {
      key,
      live: false,
      release: () => {
        void handle.release().catch(() => {
          // 订阅已经结束时 release 会失败，这里没有需要恢复的状态。
        });
      },
    };
    subscription = active;
    try {
      await handle.ready;
      if (stopped || subscription !== active) return;
      active.live = true;
    } catch {
      if (subscription === active) subscription = null;
      try {
        active.release();
      } catch {
        // 同上，释放失败不额外处理。
      }
    }
  }

  async function reconcile(): Promise<void> {
    if (!env.desktopAvailable()) {
      releaseSubscription();
      return;
    }
    const info = await env.readTarget();
    if (!info) {
      releaseSubscription();
      return;
    }
    await ensureSubscription(info.helperId, info.target);
  }

  function kick(): void {
    if (stopped) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (polling) {
      rerun = true;
      return;
    }
    void tick();
  }

  async function tick(): Promise<void> {
    if (stopped || polling) return;
    polling = true;
    try {
      await reconcile();
    } catch {
      releaseSubscription();
    } finally {
      polling = false;
      if (!stopped) {
        if (rerun) {
          rerun = false;
          timer = setTimeout(() => void tick(), 0);
        } else {
          timer = setTimeout(() => void tick(), pollMs);
        }
      }
    }
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    releaseSubscription();
  }

  kick();
  return stop;
}
