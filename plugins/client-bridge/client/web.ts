import { Platform } from "react-native";

interface WebEventTarget {
  addEventListener(
    type: string,
    listener: () => void,
    options?: { passive?: boolean },
  ): void;
  removeEventListener(type: string, listener: () => void): void;
}

interface WebDocument extends WebEventTarget {
  readonly visibilityState: string;
}

declare const window: WebEventTarget;
declare const document: WebDocument;

/**
 * 把桌面 Web 端的用户交互上报给 controller，供 client-bridge 判断哪个 client
 * 正在被使用。监听的事件和 Paseo 自己的 client activity 一致；焦点和可见性
 * 也视为交互，因为用户切回应用时通常就是在使用它。
 * native 端没有这些事件，返回 no-op。
 */
export function subscribeUserActivity(onActivity: () => void): () => void {
  if (Platform.OS !== "web") return () => {};
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};

  let lastAt = 0;
  const fire = (): void => {
    const now = Date.now();
    // 一次操作可能同时触发多个事件；本地去抖，controller 还会再做 5 秒节流。
    if (now - lastAt < 1_000) return;
    lastAt = now;
    onActivity();
  };
  const onVisibilityChange = (): void => {
    if (document.visibilityState === "visible") fire();
  };

  window.addEventListener("focus", fire);
  window.addEventListener("pointerdown", fire, { passive: true });
  window.addEventListener("keydown", fire);
  window.addEventListener("wheel", fire, { passive: true });
  window.addEventListener("touchstart", fire, { passive: true });
  document.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    window.removeEventListener("focus", fire);
    window.removeEventListener("pointerdown", fire);
    window.removeEventListener("keydown", fire);
    window.removeEventListener("wheel", fire);
    window.removeEventListener("touchstart", fire);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
