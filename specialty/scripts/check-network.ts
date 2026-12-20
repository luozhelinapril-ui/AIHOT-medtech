// 网络连通检查：这台机器能不能访问 GitHub、模型服务和每一个信源。
// 用法：node scripts/check-network.ts        （不需要 npm install，不需要任何密钥）
// 需要代理时：HTTPS_PROXY=http://127.0.0.1:7890 NODE_USE_ENV_PROXY=1 node scripts/check-network.ts
//
// 除了“通不通”，还顺带回答 P1 的两个问题：
//   1. PubMed 草稿查询每天大约命中多少条；
//   2. ClinicalTrials.gov 的器械 / 企业发起方过滤语法是否被接受，每天大约多少条。

import { readFileSync } from "node:fs";

const TIMEOUT_MS = 20_000;
const UA = "AIHOT-MedTech/0.1 (daily medtech digest; network check)";

type Target = { group: string; name: string; url: string; expect?: "rss" | "json" | "any" };
type Result = Target & { ok: boolean; status: string; ms: number; detail: string };

const sources = JSON.parse(readFileSync(new URL("../config/sources.json", import.meta.url), "utf8")).sources as Array<{
  id: string; name: string; kind: string; status: string; config: Record<string, unknown>;
}>;

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const yesterday = ymd(new Date(Date.now() - 2 * 86_400_000));

const pubmed = sources.find((s) => s.id === "pubmed");
const pubmedQuery = String(pubmed?.config.query ?? "surgery");
const pubmedCountUrl =
  "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&retmax=0&datetype=edat&reldate=1&term=" +
  encodeURIComponent(pubmedQuery);

const ctgov = (advanced: string) =>
  "https://clinicaltrials.gov/api/v2/studies?format=json&countTotal=true&pageSize=3" +
  "&fields=" + encodeURIComponent("NCTId,BriefTitle,LeadSponsorName,LeadSponsorClass,StudyFirstPostDate") +
  "&filter.advanced=" + encodeURIComponent(advanced);

const targets: Target[] = [
  { group: "基础", name: "GitHub", url: "https://github.com", expect: "any" },
  { group: "基础", name: "GitHub API", url: "https://api.github.com", expect: "json" },
  { group: "基础", name: "npm registry", url: "https://registry.npmjs.org/typescript/latest", expect: "json" },
  { group: "模型", name: "DeepSeek（无密钥，401 即算连通）", url: "https://api.deepseek.com/models", expect: "any" },
  { group: "模型", name: "Kimi 国内站（无密钥，401 即算连通）", url: "https://api.moonshot.cn/v1/models", expect: "any" },
  { group: "PubMed", name: "E-utilities 连通", url: "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/einfo.fcgi?retmode=json", expect: "json" },
  { group: "PubMed", name: "草稿查询：最近 1 天命中数", url: pubmedCountUrl, expect: "json" },
  { group: "CT.gov", name: "API v2 连通", url: "https://clinicaltrials.gov/api/v2/version", expect: "json" },
  { group: "CT.gov", name: `器械干预 · 首次发布 ≥ ${yesterday}`, url: ctgov(`AREA[InterventionType]DEVICE AND AREA[StudyFirstPostDate]RANGE[${yesterday},MAX]`), expect: "json" },
  { group: "CT.gov", name: `器械干预 · 企业主发起 · 首次发布 ≥ ${yesterday}`, url: ctgov(`AREA[InterventionType]DEVICE AND AREA[LeadSponsorClass]INDUSTRY AND AREA[StudyFirstPostDate]RANGE[${yesterday},MAX]`), expect: "json" },
  { group: "CT.gov", name: `器械干预 · 最近更新 ≥ ${yesterday}`, url: ctgov(`AREA[InterventionType]DEVICE AND AREA[LastUpdatePostDate]RANGE[${yesterday},MAX]`), expect: "json" },
];

for (const s of sources) {
  const feeds = (s.config.feedUrls as string[] | undefined) ?? [];
  for (const url of feeds) targets.push({ group: "媒体", name: `${s.name}${s.status === "probe" ? "（probe）" : ""}`, url, expect: "rss" });
  if (s.kind === "web_list" && typeof s.config.url === "string") targets.push({ group: "媒体", name: `${s.name}（列表页，probe）`, url: s.config.url, expect: "any" });
}

function describeError(err: unknown): string {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return `超时（>${TIMEOUT_MS / 1000}s）`;
  const code = e?.cause?.code ?? "";
  const hint: Record<string, string> = {
    ENOTFOUND: "域名解析失败（DNS）",
    ECONNREFUSED: "连接被拒绝",
    ECONNRESET: "连接被重置（可能被拦截）",
    UND_ERR_CONNECT_TIMEOUT: "连接超时",
    UND_ERR_SOCKET: "连接中断",
    CERT_HAS_EXPIRED: "证书过期",
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: "证书无法验证（可能有中间人代理）",
    SELF_SIGNED_CERT_IN_CHAIN: "证书链中有自签名证书（可能有中间人代理）",
  };
  return [hint[code] ?? code, e?.cause?.message ?? e?.message].filter(Boolean).join(" · ").slice(0, 160);
}

function summarize(t: Target, status: number, contentType: string, body: string): string {
  if (t.expect === "rss") {
    const items = (body.match(/<item[\s>]/g) ?? []).length + (body.match(/<entry[\s>]/g) ?? []).length;
    const newest = body.match(/<(?:pubDate|updated|dc:date)>([^<]+)</)?.[1]?.trim() ?? "";
    return items > 0 ? `${items} 条，最新：${newest}` : `不是 RSS？content-type=${contentType}`;
  }
  if (t.expect === "json") {
    try {
      const j = JSON.parse(body);
      if (j?.esearchresult?.count !== undefined) return `命中 ${j.esearchresult.count} 条`;
      if (j?.totalCount !== undefined) {
        const sample = (j.studies ?? []).slice(0, 3).map((st: any) => {
          const p = st.protocolSection ?? {};
          const sp = p.sponsorCollaboratorsModule?.leadSponsor ?? {};
          return `${p.identificationModule?.nctId}｜${sp.name}（${sp.class}）`;
        });
        return `共 ${j.totalCount} 条；样例：${sample.join("；") || "无"}`;
      }
      return "JSON 正常";
    } catch {
      return status >= 400 ? body.replace(/\s+/g, " ").slice(0, 160) : `不是 JSON，content-type=${contentType}`;
    }
  }
  return `content-type=${contentType}`;
}

async function check(t: Target): Promise<Result> {
  const start = Date.now();
  try {
    const res = await fetch(t.url, {
      headers: { "user-agent": UA, accept: "application/rss+xml, application/xml, application/json, text/html;q=0.8, */*;q=0.5" },
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await res.text();
    const ms = Date.now() - start;
    const reachable = res.status < 500;
    const ok = res.ok || (t.group === "模型" && res.status === 401);
    const detail = summarize(t, res.status, res.headers.get("content-type") ?? "", body);
    return { ...t, ok: ok && reachable, status: String(res.status), ms, detail };
  } catch (err) {
    return { ...t, ok: false, status: "ERR", ms: Date.now() - start, detail: describeError(err) };
  }
}

const proxyVars = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NODE_USE_ENV_PROXY"]
  .filter((k) => process.env[k]).map((k) => `${k}=${process.env[k]}`);
console.log(`Node ${process.version}｜代理环境变量：${proxyVars.join(" ") || "无"}｜${new Date().toISOString()}`);
if ((process.env.HTTPS_PROXY || process.env.https_proxy) && process.env.NODE_USE_ENV_PROXY !== "1") {
  console.log("⚠️  设置了 HTTPS_PROXY 但没有 NODE_USE_ENV_PROXY=1：Node 的 fetch 不会走这个代理。");
}
console.log("");

const results: Result[] = [];
const queue = [...targets];
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let t = queue.shift(); t; t = queue.shift()) results.push(await check(t));
}));
results.sort((a, b) => targets.indexOf(a) - targets.indexOf(b));

let group = "";
for (const r of results) {
  if (r.group !== group) { group = r.group; console.log(`\n【${group}】`); }
  console.log(`${r.ok ? "✅" : "❌"} ${r.name}  [${r.status}, ${r.ms}ms]  ${r.detail}`);
  if (!r.ok) console.log(`     ${r.url.slice(0, 140)}`);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n合计 ${results.length} 项，失败 ${failed} 项。把以上全部输出复制给 Claude 即可。`);
