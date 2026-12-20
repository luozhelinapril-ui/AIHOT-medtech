// ② 补全：抓正文 → 提取文本 → 内容哈希 → 只追加归档。失败保持待处理，不写假正文。
import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { BlockedError, fetchText } from "../lib/http.ts";
import { extractMainText, metaPublishedAt, plainText } from "../lib/html.ts";
import { appendJsonl, ensureDir, exists, readJsonlTree, sha256, writeJsonAtomic } from "../lib/fsx.ts";
import { readRaw } from "../collect/index.ts";

export interface EnrichedRecord {
  itemId: string;
  url: string;
  fetchedAt: string;
  status: "ok" | "empty" | "blocked" | "error";
  body?: string;
  bodyHash?: string;
  countries?: string[];
  title?: string;
  publishedAt?: string;
  httpStatus?: number;
  error?: string;
  fromCache: boolean;
}

const CACHE = path.join(".cache", "enrich");
const OUT = path.join("data", "enriched");

async function enrichOne(item: { id: string; url: string; title: string; body?: string; publishedAt: string | null }, now: Date): Promise<EnrichedRecord> {
  if (item.body && item.body.length >= 100) {
    return { itemId: item.id, url: item.url, fetchedAt: now.toISOString(), status: "ok", body: item.body, bodyHash: sha256(item.body), title: item.title, publishedAt: item.publishedAt ?? undefined, fromCache: true };
  }
  const cacheFile = path.join(CACHE, `${sha256(item.url).slice(0, 24)}.json`);
  if (await exists(cacheFile)) {
    const cached = JSON.parse(await readFile(cacheFile, "utf8")) as EnrichedRecord;
    return { ...cached, itemId: item.id, fromCache: true };
  }
  try {
    const response = await fetchText(item.url, { timeoutMs: 25_000, retries: 1, validate: (body) => body.length > 300 });
    const body = extractMainText(response.body);
    const publishedAt = metaPublishedAt(response.body);
    const firstLine = plainText(response.body.slice(0, 4000)).split("\n").find((line) => line.length > 10);
    const record: EnrichedRecord = body
      ? { itemId: item.id, url: item.url, fetchedAt: now.toISOString(), status: "ok", body, bodyHash: sha256(body), title: item.title || firstLine, publishedAt: publishedAt ?? item.publishedAt ?? undefined, httpStatus: response.status, fromCache: false }
      : { itemId: item.id, url: item.url, fetchedAt: now.toISOString(), status: "empty", title: item.title, publishedAt: item.publishedAt ?? undefined, httpStatus: response.status, error: "未提取到正文（页面可能是 JS 渲染或需登录）", fromCache: false };
    if (record.status === "ok") await writeFile(cacheFile, JSON.stringify(record), { flag: "wx" });
    return record;
  } catch (error) {
    return {
      itemId: item.id,
      url: item.url,
      fetchedAt: now.toISOString(),
      status: error instanceof BlockedError ? "blocked" : "error",
      title: item.title,
      publishedAt: item.publishedAt ?? undefined,
      error: String(error),
      fromCache: false
    };
  }
}

export async function runEnrich(fromDate: string, toDate: string, limit = 200, filter?: (item: import("../lib/types.ts").Item) => boolean): Promise<{ total: number; ok: number; failed: number; pendingAfterLimit: number; output: string }> {
  await ensureDir(CACHE);
  const raw = await readRaw(fromDate, toDate);
  const items = filter ? raw.items.filter(filter) : raw.items;
  const existing = await readJsonlTree(OUT);
  const done = new Set(existing.records.filter((record) => record.status === "ok").map((record) => record.itemId as string));
  // PubMed/CT.gov 的摘要已足够判断，不重复抓网页正文。
  const pending = items
    .filter((item) => !done.has(item.id))
    .filter((item) => item.sourceId !== "pubmed" && item.sourceId !== "ctgov")
    .slice(0, limit);
  const now = new Date();
  // 同一域名串行限速，避免给站点造成压力。
  const lastByHost = new Map<string, number>();
  const records: EnrichedRecord[] = [];
  for (const item of pending) {
    const host = (() => {
      try {
        return new URL(item.url).hostname;
      } catch {
        return "unknown";
      }
    })();
    const wait = 800 - (Date.now() - (lastByHost.get(host) ?? 0));
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const record = await enrichOne(item, now);
    lastByHost.set(host, Date.now());
    records.push(record);
    if (records.length % 20 === 0) process.stderr.write(`enrich ${records.length}/${pending.length}\n`);
  }
  const [year, month, day] = toDate.split("-");
  const outFile = path.join(OUT, year, month, `${day}.jsonl`);
  await appendJsonl(outFile, records);
  const summary = {
    from: fromDate,
    to: toDate,
    at: now.toISOString(),
    total: items.length,
    pending: pending.length,
    ok: records.filter((record) => record.status === "ok").length,
    empty: records.filter((record) => record.status === "empty").length,
    blocked: records.filter((record) => record.status === "blocked").length,
    failed: records.filter((record) => record.status === "error").length,
    pendingAfterLimit: 0
  };
  const pendingAfterLimit = Math.max(0, items.filter((item) => !done.has(item.id) && item.sourceId !== "pubmed" && item.sourceId !== "ctgov").length - pending.length);
  summary.pendingAfterLimit = pendingAfterLimit;
  await writeJsonAtomic(path.join("data", "health", `enrich-${toDate}.json`), summary);
  return { total: items.length, ok: summary.ok, failed: summary.empty + summary.blocked + summary.failed, pendingAfterLimit, output: outFile };
}

/** 读取补全结果，按 itemId 取最新成功正文。 */
export async function readEnriched(): Promise<Map<string, EnrichedRecord>> {
  const { records } = await readJsonlTree(OUT);
  const map = new Map<string, EnrichedRecord>();
  for (const record of records) {
    if (record.status !== "ok") continue;
    const prior = map.get(record.itemId);
    if (!prior || (record.fetchedAt ?? "") >= (prior.fetchedAt ?? "")) map.set(record.itemId, record as EnrichedRecord);
  }
  return map;
}
