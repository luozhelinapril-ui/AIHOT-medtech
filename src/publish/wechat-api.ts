// 微信公众号接口：取 access_token、上传永久图片素材、新建/删除草稿。
// 只用草稿箱相关接口：未认证企业号的“发布/群发”接口已于 2025-07 被回收（见 docs/PUBLISHING.md），
// 群发由 ZL 在手机「订阅号助手」里点一下完成。
//
// 网络：微信要求调用方 IP 在公众号后台白名单里。.env 里开着代理时，必须把 api.weixin.qq.com
// 加进 NO_PROXY，否则微信看到的是代理节点的 IP。密钥只从 .env 读，不写日志。
import { existsSync, readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { readJson, writeJson } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";

const BASE = "https://api.weixin.qq.com";

export class WechatError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const HINTS: Record<number, string> = {
  40164: "调用方 IP 不在白名单：到 公众号后台 → 设置与开发 → 开发接口管理 → IP 白名单，加入上面 errmsg 里的 IP。若 .env 开着代理，先确认 NO_PROXY 含 api.weixin.qq.com",
  40001: "AppSecret 不对或 access_token 失效：核对 .env 的 WECHAT_APPSECRET",
  40125: "AppSecret 不对：核对 .env 的 WECHAT_APPSECRET（后台重置过就要更新）",
  40013: "AppID 不对：核对 .env 的 WECHAT_APPID",
  48001: "这个账号没有该接口权限（未认证账号的发布/群发接口已被回收；草稿接口若也报这个，只能人工复制或先完成认证）",
  45009: "接口调用次数超过每日上限，明天再试",
  40007: "media_id 无效：封面素材可能被删了，删掉 data/state/wechat.json 里的封面记录后重试",
  45003: "标题超过 32 字",
  45004: "摘要超过 120 字",
  45002: "正文太长",
  41005: "没有收到图片文件",
  40009: "图片太大（永久图片素材上限 10MB，建议封面 < 2MB）",
};

type Transport = (url: string, init: RequestInit) => Promise<unknown>;
let transport: Transport = async (url, init) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  if (!res.ok) throw new WechatError(-1, `HTTP ${res.status}：${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new WechatError(-1, `微信返回的不是 JSON：${text.slice(0, 200)}`);
  }
};
/** 测试用：替换网络层。 */
export function setWechatTransport(t: Transport) {
  transport = t;
}

async function call<T>(path: string, init: RequestInit): Promise<T> {
  const data = (await transport(`${BASE}${path}`, init)) as { errcode?: number; errmsg?: string } & T;
  if (data.errcode) {
    const hint = HINTS[data.errcode];
    throw new WechatError(data.errcode, `微信接口 ${path.split("?")[0]} 报错 ${data.errcode}：${data.errmsg ?? ""}${hint ? `\n→ ${hint}` : ""}`);
  }
  return data;
}

const postJson = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json; charset=utf-8" },
  // 微信要求中文按原样传，不要转义成 \uXXXX
  body: JSON.stringify(body),
});

export function credentials(): { appid: string; secret: string } {
  const appid = process.env.WECHAT_APPID?.trim();
  const secret = process.env.WECHAT_APPSECRET?.trim();
  if (!appid || !secret) throw new WechatError(-2, "未配置公众号：请在 .env 填写 WECHAT_APPID、WECHAT_APPSECRET（公众号后台 → 设置与开发 → 开发接口管理）");
  return { appid, secret };
}

/** 开着代理、却没有把微信接口排除在外时，返回一句提醒。 */
export function proxyProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  if (!proxy) return null;
  const noProxy = (env.NO_PROXY || env.no_proxy || "").split(",").map((s) => s.trim().replace(/^\*?\./, ""));
  if (noProxy.some((h) => h === "api.weixin.qq.com" || h === "weixin.qq.com" || h === "qq.com" || h === "*")) return null;
  return `.env 开着代理（${proxy}），但 NO_PROXY 没有 api.weixin.qq.com：微信会看到代理节点的 IP，白名单对不上。请在 .env 的 NO_PROXY 末尾加上 ,api.weixin.qq.com`;
}

interface TokenCache { appid: string; token: string; expiresAt: number }

/** 稳定版 access_token（/cgi-bin/stable_token）：多处调用不会互相顶掉；本地缓存到快过期。 */
export async function accessToken(force = false): Promise<string> {
  const { appid, secret } = credentials();
  const file = paths.cache("wechat-token.json");
  const cached = readJson<TokenCache | null>(file, null);
  if (!force && cached?.appid === appid && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;
  const res = await call<{ access_token: string; expires_in: number }>("/cgi-bin/stable_token", postJson({
    grant_type: "client_credential", appid, secret, force_refresh: false,
  }));
  writeJson(file, { appid, token: res.access_token, expiresAt: Date.now() + res.expires_in * 1000 } satisfies TokenCache);
  return res.access_token;
}

/** 带 token 调用；token 失效（40001/42001）时刷新一次再试。 */
async function withToken<T>(path: (token: string) => string, init: () => RequestInit): Promise<T> {
  try {
    return await call<T>(path(await accessToken()), init());
  } catch (err) {
    if (err instanceof WechatError && (err.code === 40001 || err.code === 42001)) return call<T>(path(await accessToken(true)), init());
    throw err;
  }
}

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif" };

/** 上传永久图片素材（封面要求永久 MediaID）。 */
export async function uploadPermanentImage(file: string): Promise<{ mediaId: string; url?: string }> {
  if (!existsSync(file)) throw new WechatError(-3, `封面文件不存在：${file}`);
  const type = MIME[extname(file).toLowerCase()];
  if (!type) throw new WechatError(-3, `封面只支持 png / jpg / gif：${file}`);
  const bytes = readFileSync(file);
  const res = await withToken<{ media_id: string; url?: string }>(
    (t) => `/cgi-bin/material/add_material?access_token=${encodeURIComponent(t)}&type=image`,
    () => {
      const form = new FormData();
      form.append("media", new Blob([bytes], { type }), basename(file));
      return { method: "POST", body: form };
    },
  );
  return { mediaId: res.media_id, url: res.url };
}

export interface DraftArticle {
  title: string;
  author: string;
  digest: string;
  content: string;
  thumb_media_id: string;
  content_source_url?: string;
  need_open_comment?: 0 | 1;
  only_fans_can_comment?: 0 | 1;
}

export async function addDraft(article: DraftArticle): Promise<string> {
  const res = await withToken<{ media_id: string }>(
    (t) => `/cgi-bin/draft/add?access_token=${encodeURIComponent(t)}`,
    () => postJson({ articles: [{ article_type: "news", ...article }] }),
  );
  return res.media_id;
}

export async function deleteDraft(mediaId: string): Promise<void> {
  await withToken((t) => `/cgi-bin/draft/delete?access_token=${encodeURIComponent(t)}`, () => postJson({ media_id: mediaId }));
}

/** 草稿总数：只读、无副作用，用于自检。 */
export async function draftCount(): Promise<number> {
  const res = await withToken<{ total_count: number }>((t) => `/cgi-bin/draft/count?access_token=${encodeURIComponent(t)}`, () => ({ method: "GET" }));
  return res.total_count;
}
