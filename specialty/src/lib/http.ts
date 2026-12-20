// HTTP 访问：超时、有限重试、退避、封锁识别。被拦时明确报错，不伪装身份、不绕过。
import { sha256 } from "./fsx.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface FetchAttempt {
  url: string;
  status?: number;
  error?: string;
  startedAt: string;
  durationMs: number;
  retryAfter?: string;
}

export interface FetchResult {
  url: string;
  status: number;
  body: string;
  contentType: string;
  attempts: FetchAttempt[];
}

export class BlockedError extends Error {
  status: number;
  constructor(url: string, status: number) {
    super(`BLOCKED ${status} ${url}`);
    this.status = status;
  }
}

export class HttpError extends Error {
  status?: number;
  attempts: FetchAttempt[];
  constructor(message: string, status: number | undefined, attempts: FetchAttempt[]) {
    super(message);
    this.status = status;
    this.attempts = attempts;
  }
}

export interface FetchOptions {
  timeoutMs?: number;
  retries?: number;
  headers?: Record<string, string>;
  validate?: (body: string) => boolean;
  fetcher?: typeof fetch;
}

const DEFAULT_HEADERS: Record<string, string> = {
  "user-agent": "AIHOT-MedTech/0.2 (personal research digest; contact: owner)",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7",
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8"
};

const BLOCKED_STATUSES = new Set([401, 403, 412, 451]);
const WAF_STATUSES = new Set([202]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const execFileAsync = promisify(execFile);

/** 部分站点对 Node fetch 的 TLS 握手不兼容；curl 作为同 UA 的传输后备，不改变请求身份。 */
async function curlFetch(url: string, timeoutMs: number, headers: Record<string, string>): Promise<string> {
  const args = ["--fail", "--location", "--silent", "--show-error", "--max-time", String(Math.ceil(timeoutMs / 1000))];
  for (const [key, value] of Object.entries(headers)) args.push("-H", `${key}: ${value}`);
  args.push(url);
  const { stdout } = await execFileAsync("curl", args, { maxBuffer: 16_000_000 });
  return stdout;
}

/** 一个 URL 只请求一次；重试由 fetchText 负责。 */
export async function fetchText(url: string, options: FetchOptions = {}): Promise<FetchResult> {
  const timeoutMs = options.timeoutMs ?? 25_000;
  const retries = options.retries ?? 2;
  const attempts: FetchAttempt[] = [];
  let lastError = "";
  for (let attempt = 0; attempt <= retries; attempt++) {
    const startedAt = new Date().toISOString();
    const started = Date.now();
    try {
      const response = await (options.fetcher ?? fetch)(url, {
        headers: { ...DEFAULT_HEADERS, ...options.headers },
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs)
      });
      const body = await response.text();
      attempts.push({ url, status: response.status, startedAt, durationMs: Date.now() - started });
      if (BLOCKED_STATUSES.has(response.status) || (WAF_STATUSES.has(response.status) && /challenge|captcha|waf|验证/i.test(body))) {
        throw new BlockedError(url, response.status);
      }
      if (response.status === 429 || response.status >= 500) {
        lastError = `HTTP ${response.status}`;
        if (attempt < retries) {
          const retryAfter = response.headers.get("retry-after") ?? undefined;
          const wait = retryAfter ? Number(retryAfter) * 1000 : Math.min(8000, 500 * 2 ** attempt);
          attempts[attempts.length - 1].retryAfter = retryAfter ?? undefined;
          await sleep(wait);
          continue;
        }
        throw new HttpError(lastError, response.status, attempts);
      }
      if (!response.ok) throw new HttpError(`HTTP ${response.status}`, response.status, attempts);
      if (options.validate && !options.validate(body)) throw new HttpError("响应内容未通过校验（可能被拦截或结构变更）", response.status, attempts);
      return { url: response.url || url, status: response.status, body, contentType: response.headers.get("content-type") ?? "", attempts };
    } catch (error) {
      if (error instanceof BlockedError) throw error;
      if (error instanceof HttpError) throw error;
      lastError = String(error);
      attempts.push({ url, error: lastError, startedAt, durationMs: Date.now() - started });
      if (attempt < retries) {
        await sleep(Math.min(8000, 500 * 2 ** attempt));
        continue;
      }
      try {
        const body = await curlFetch(url, timeoutMs, { ...DEFAULT_HEADERS, ...options.headers });
        attempts.push({ url, status: 200, startedAt, durationMs: Date.now() - started });
        if (options.validate && !options.validate(body)) throw new Error("curl 响应未通过校验");
        return { url, status: 200, body, contentType: "", attempts };
      } catch (curlError) {
        attempts.push({ url, error: `curl: ${String(curlError)}`, startedAt, durationMs: Date.now() - started });
      }
      throw new HttpError(lastError, undefined, attempts);
    }
  }
  throw new HttpError(lastError || "unknown http failure", undefined, attempts);
}

/** 抓取结果的稳定指纹，写进健康记录便于复验。 */
export function responseFingerprint(body: string): string {
  return sha256(body).slice(0, 16);
}
