import type { PluginServerContext } from "@getpaseo/plugin/server";
import { sshAgentTargetSubscription, type ClientTarget } from "../shared/target";

interface Subscriber {
  // helper 上报的目标；可能为 null，表示 helper 没有发现可用 agent。
  target: ClientTarget | null;
}

/** 按 helperId 保存的强制目标；null 表示使用 helper 上报的自动目标。 */
export type SshAgentTargetOverrides = Readonly<Record<string, ClientTarget | null>>;

export interface ActiveSshAgentTarget {
  /** 上报这个目标的 helperId，同时也是 client-bridge 订阅使用的 clientId。 */
  clientId: string;
  target: ClientTarget;
}

export interface SshAgentTargetTracker {
  /** 取指定 client 合并覆盖后的目标；未知 client 视为没有目标。 */
  targetFor(clientId: string): ActiveSshAgentTarget | null;
  close(): void;
}

/**
 * 桌面客户端通过订阅把自己的 ssh-agent 目标告诉 daemon。活跃 client 由 client-bridge
 * 按最后一次用户交互选择，本追踪器只按 helperId 保存目标并合并设置里的覆盖值。
 *
 * overrides 由 server 从设置中读取；覆盖值只作用于对应的 clientId，null 表示自动。
 * 合并后没有有效目标时返回 null，适配器据此回退到 daemon 本机的 SSH_AUTH_SOCK。
 */
export function createSshAgentTargetTracker(
  server: PluginServerContext,
  overrides: () => SshAgentTargetOverrides,
): SshAgentTargetTracker {
  // 同一台机器的多个 Paseo 窗口用同一个 helperId 各自订阅，见 client-bridge 的 server/link.ts。
  // 数组按订阅顺序排列，最后一个是当前订阅者，沿用它的目标；它断开后由还在线的窗口里最后订阅的那个接替。
  const subscribers = new Map<string, Subscriber[]>();

  server.handle(sshAgentTargetSubscription, (input, context) => {
    const subscriber: Subscriber = { target: input.target };
    subscribers.set(input.clientId, [...(subscribers.get(input.clientId) ?? []), subscriber]);
    void context.push({ type: "status" }).catch(() => {
      // 订阅刚断开时 push 会失败；abort 回调会负责清理。
    });
    context.signal.addEventListener(
      "abort",
      () => {
        const current = subscribers.get(input.clientId);
        if (!current?.includes(subscriber)) return;
        // 只移除断开的这个订阅；它排在最前时后面的订阅都还在线，最后一个接替成为当前订阅者。
        const remaining = current.filter((item) => item !== subscriber);
        if (remaining.length === 0) subscribers.delete(input.clientId);
        else subscribers.set(input.clientId, remaining);
      },
      { once: true },
    );
  });

  return {
    targetFor(clientId) {
      const list = subscribers.get(clientId);
      const subscriber = list?.[list.length - 1];
      if (!subscriber) return null;
      // null 覆盖值（自动）和没有覆盖记录都回退到 helper 上报的目标。
      const target = overrides()[clientId] ?? subscriber.target;
      if (!target) return null;
      return { clientId, target };
    },
    close() {
      subscribers.clear();
    },
  };
}
