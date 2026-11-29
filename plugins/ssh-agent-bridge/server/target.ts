import type { PluginServerContext } from "@getpaseo/plugin/server";
import { sshAgentTargetSubscription, type ClientTarget } from "../shared/target";

interface Subscriber {
  // helper 上报的目标；可能为 null，表示 helper 没有发现可用 agent。
  target: ClientTarget | null;
  // 订阅顺序决定活跃 client；客户端重新订阅会拿到新的 sequence。
  sequence: number;
}

/** 按 helperId 保存的强制目标；null 表示使用 helper 上报的自动目标。 */
export type SshAgentTargetOverrides = Readonly<Record<string, ClientTarget | null>>;

export interface ActiveSshAgentTarget {
  /** 上报这个目标的 helperId，同时也是 client-bridge 订阅使用的 clientId。 */
  clientId: string;
  target: ClientTarget;
}

export interface SshAgentTargetTracker {
  activeTarget(): ActiveSshAgentTarget | null;
  close(): void;
}

/**
 * 桌面客户端通过订阅把自己的 ssh-agent 目标告诉 daemon。最新订阅的 client 生效；
 * 它断开后自动回退到上一个仍然存活的 client。clientId 是 helper 的稳定 ID，
 * 适配器请求 tunnel 时带上它，避免目标来自 A 而实际由 B 的 helper 执行。
 *
 * overrides 由 server 从设置中读取；覆盖值只作用于对应的 clientId，null 表示自动。
 * 合并后没有有效目标时返回 null，适配器据此回退到 daemon 本机的 SSH_AUTH_SOCK。
 */
export function createSshAgentTargetTracker(
  server: PluginServerContext,
  overrides: () => SshAgentTargetOverrides,
): SshAgentTargetTracker {
  const subscribers = new Map<string, Subscriber>();
  let nextSequence = 1;

  server.handle(sshAgentTargetSubscription, (input, context) => {
    const subscriber: Subscriber = {
      target: input.target,
      sequence: nextSequence++,
    };
    subscribers.set(input.clientId, subscriber);
    void context.push({ type: "status" }).catch(() => {
      // 订阅刚断开时 push 会失败；abort 回调会负责清理。
    });
    context.signal.addEventListener(
      "abort",
      () => {
        // 同一个 client 可能已经重新订阅；旧订阅的 abort 不能删掉新记录。
        if (subscribers.get(input.clientId) !== subscriber) return;
        subscribers.delete(input.clientId);
      },
      { once: true },
    );
  });

  return {
    activeTarget() {
      let activeId: string | null = null;
      let active: Subscriber | null = null;
      for (const [clientId, subscriber] of subscribers) {
        if (!active || subscriber.sequence > active.sequence) {
          activeId = clientId;
          active = subscriber;
        }
      }
      if (!active || activeId === null) return null;
      // null 覆盖值（自动）和没有覆盖记录都回退到 helper 上报的目标。
      const target = overrides()[activeId] ?? active.target;
      if (!target) return null;
      return { clientId: activeId, target };
    },
    close() {
      subscribers.clear();
    },
  };
}
