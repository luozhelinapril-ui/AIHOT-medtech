// 网络请求：超时、重试、诚实的 User-Agent。被网站拒绝（403 等）时直接报错，不伪装、不绕过。
// 代理：npm 脚本用 --env-file-if-exists=.env --use-env-proxy 启动，fetch 自动走 .env 里的 HTTPS_PROXY。

export const USER_AGENT = "AIHOT-MedTech/0.1 (daily surgical medtech digest; contact via GitHub luozhelinapril-ui)";

export class FetchError extends Error {
  readonly status: number | null;
  readonly code: string;
  constructor(message: string, status: number | null, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface FetchOptions {
  timeoutMs?: number;
  retries?: number;
  accept?: string;
  /** 两次请求之间至少间隔多少毫秒（PubMed 无 key 时每秒最多 3 次）。 */
  minIntervalMs?: number;
}

const lastRequestAt = new Map<string, number>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function describe(err: unknown): { code: string; message: string } {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return { code: "TIMEOUT", message: "请求超时" };
  return { code: e?.cause?.code ?? e?.name ?? "NETWORK", message: e?.cause?.message ?? e?.message ?? String(err) };
}

/** 取回文本。网络错误、超时、429、5xx 会重试；其他 4xx 立即失败。 */
export async function fetchText(url: string, opts: FetchOptions = {}): Promise<{ text: string; status: number; finalUrl: string }> {
  const { timeoutMs = 30_000, retries = 2, accept = "*/*", minIntervalMs = 0 } = opts;
  const host = new URL(url).host;
  let last: FetchError | null = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(attempt * 3000);
    if (minIntervalMs) {
      const wait = (lastRequestAt.get(host) ?? 0) + minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastRequestAt.set(host, Date.now());
    }
    try {
      const res = await fetch(url, {
        headers: { "user-agent": USER_AGENT, accept },
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (res.ok) return { text, status: res.status, finalUrl: res.url || url };
      last = new FetchError(`HTTP ${res.status}：${text.replace(/\s+/g, " ").slice(0, 200)}`, res.status, `HTTP_${res.status}`);
      if (res.status !== 429 && res.status < 500) break;
    } catch (err) {
      const d = describe(err);
      last = new FetchError(d.message, null, d.code);
    }
  }
  throw last ?? new FetchError("未知错误", null, "UNKNOWN");
}

export async function fetchJson<T = unknown>(url: string, opts: FetchOptions = {}): Promise<T> {
  const { text } = await fetchText(url, { accept: "application/json", ...opts });
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new FetchError(`返回的不是 JSON：${text.slice(0, 120)}`, 200, "BAD_JSON");
  }
}
