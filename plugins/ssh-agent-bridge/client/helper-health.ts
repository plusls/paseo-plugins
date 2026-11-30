const HEALTH_TIMEOUT_MS = 2_000;

export interface HelperProbe {
  port: number;
  pid: number;
  token: string;
}

/**
 * 向 ready.json 记录的 helper 发一次带 token 的 /health，确认应答的就是它。
 * helper 被强杀时来不及删除 ready.json，残留记录会让插件一直保留一个不会再有数据的订阅，设置页也显示运行中；
 * 所以只有应答 200、`ok: true` 且 pid 与记录一致才算 helper 还在。
 * 渲染进程只能用 fetch，这里不用 client-bridge 命令行的挑战应答：判断结果只影响本机的界面和订阅，
 * 不会据此结束进程。超时、网络错误和内容不符都按“helper 不在”处理。
 */
export async function helperResponds(
  probe: HelperProbe,
  fetchImpl: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
  timeoutMs = HEALTH_TIMEOUT_MS,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`http://127.0.0.1:${probe.port}/health`, {
      headers: { Authorization: `Bearer ${probe.token}` },
      signal: controller.signal,
    });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return (
      typeof body === "object" &&
      body !== null &&
      (body as { ok?: unknown }).ok === true &&
      (body as { pid?: unknown }).pid === probe.pid
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
