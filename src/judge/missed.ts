// “漏了”诊断（W3）：ZL 在微信里回复“漏了 <链接>”后，反馈命令只负责记录（src/feedback/cli.ts，发布侧）；
// 这里负责回答“它为什么没进日报”，并给出系统现在会给它打多少分。结果追加到 data/feedback/diagnoses.jsonl。
//
// 诊断的环节，按流水线顺序：
//   uncovered      没采到，链接所在网站不在信源里                → 信源建议（D-006：只记录，不自动加）
//   not_collected  网站在信源里，但这条没出现在 feed / 接口里   → 检查信源的抓取方式
//   out_of_scope   采到了，但不在当期出刊范围（旧稿 / 无日期）
//   not_judged     采到了、在范围内，但没判断（超过每日上限，或判断失败）
//   blocked        预筛拦下
//   low_score      判断了，分数低于门槛                         → 评分标准的校准样本（W4）
//   not_used       过了门槛，但编排时没用上（被归并 / 版面已满）
//   used           其实已经见报了
import { appendJsonl, readJson, readJsonl } from "../lib/jsonl.ts";
import { loadSources } from "../lib/config.ts";
import { fetchText } from "../lib/http.ts";
import { readPublicationDate } from "../lib/dates.ts";
import { shortHash } from "../lib/ids.ts";
import { log } from "../lib/log.ts";
import { paths } from "../lib/paths.ts";
import { addDays, bjDay, daysBetween } from "../lib/time.ts";
import { truncate } from "../lib/text.ts";
import { normalizeUrl } from "../lib/url.ts";
import type { FeedbackEvent, Item, Judgment } from "../lib/types.ts";
import { readDetail } from "../collect/web-list.ts";
import { judgeItem } from "./index.ts";

export type MissedStage = "uncovered" | "not_collected" | "out_of_scope" | "not_judged" | "blocked" | "low_score" | "not_used" | "used";

export interface Diagnosis {
  eventId: string;
  url: string;
  at: string;
  stage: MissedStage;
  detail: string;
  itemId?: string;
  title?: string;
  /** 没采到的链接：现在抓下来按当前标准判断的结果（看系统会不会选它） */
  rejudge?: { verdict: string; avgScore?: number; threshold?: number; passed?: boolean; why?: string };
}

const STAGE_TEXT: Record<MissedStage, string> = {
  uncovered: "没采到：这个网站不在信源里",
  not_collected: "没采到：网站在信源里，但这条没出现在信源的 feed / 接口里",
  out_of_scope: "采到了，但不在当期出刊范围",
  not_judged: "采到了，但没有判断",
  blocked: "被预筛拦下",
  low_score: "判断了，但分数低于门槛",
  not_used: "过了门槛，但编排时没用上",
  used: "其实已经见报",
};

const LOOKBACK_DAYS = 14;

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** 信源覆盖的网站（feed、列表页、接口所在的域名）。 */
export function coveredHosts(): Map<string, string> {
  const hosts = new Map<string, string>();
  for (const s of loadSources()) {
    const urls: string[] = [...(s.config.feedUrls ?? []), s.config.url, s.config.apiBase].filter(Boolean);
    if (s.kind === "pubmed") urls.push("https://pubmed.ncbi.nlm.nih.gov/");
    if (s.kind === "ctgov") urls.push("https://clinicaltrials.gov/");
    for (const u of urls) hosts.set(hostOf(u), s.name);
  }
  return hosts;
}

function matchesHost(host: string, hosts: Map<string, string>): string | undefined {
  for (const [h, name] of hosts) if (host === h || host.endsWith(`.${h}`) || h.endsWith(`.${host}`)) return name;
  return undefined;
}

interface Lookup { items: Item[]; judgments: Map<string, Judgment>; reported: Record<string, { day: string; used?: boolean }>; judgedIndex: Record<string, unknown> }

function lookup(today: string): Lookup {
  const days = daysBetween(addDays(today, -(LOOKBACK_DAYS - 1)), today);
  return {
    items: days.flatMap((d) => readJsonl<Item>(paths.dayFile("raw", d))),
    judgments: new Map(days.flatMap((d) => readJsonl<Judgment>(paths.dayFile("judged", d))).map((j) => [j.itemId, j])),
    reported: readJson(paths.state("reported.json"), {}),
    judgedIndex: readJson(paths.state("judged.json"), {}),
  };
}

/** 诊断一条“漏了”的链接。没采到的会去抓取并按当前标准判断一次（约 4 次模型调用）。 */
export async function diagnoseUrl(url: string, eventId: string, opts: { now?: Date; rejudge?: boolean } = {}): Promise<Diagnosis> {
  const now = opts.now ?? new Date();
  const base = { eventId, url, at: now.toISOString() };
  const norm = normalizeUrl(url) ?? url;
  const db = lookup(bjDay(now));
  const item = db.items.find((i) => i.canonicalUrl === norm || normalizeUrl(i.url) === norm);

  if (item) {
    const j = db.judgments.get(item.id);
    const r = db.reported[item.id];
    const title = j?.writing?.titleZh ?? item.title;
    const at = { itemId: item.id, title };
    if (r?.used) return { ...base, ...at, stage: "used", detail: `已在 ${r.day} 那期见报` };
    if (!j) {
      const age = item.publishedAt ? (new Date(item.collectedAt).getTime() - new Date(item.publishedAt).getTime()) / 3600_000 : null;
      if (age === null) return { ...base, ...at, stage: "out_of_scope", detail: "没有可信的发布日期，不进入日报" };
      if (age > 30) return { ...base, ...at, stage: "out_of_scope", detail: `第一次采到时已发布 ${Math.round(age)} 小时（${item.sourceName}），按出刊范围算旧稿` };
      return { ...base, ...at, stage: "not_judged", detail: `${item.sourceName} 当天的条目超过每日上限，或判断时模型出错` };
    }
    if (j.prefilter.verdict === "BLOCK") return { ...base, ...at, stage: "blocked", detail: `预筛理由：${j.prefilter.reason ?? "无"}` };
    if (!j.passed) {
      return { ...base, ...at, stage: "low_score", detail: `平均 ${j.avgScore} 分（两次 ${j.scores?.join("/")}），门槛 ${j.threshold}；评分理由：${j.scoreWhy?.[0] ?? ""}` };
    }
    return { ...base, ...at, stage: "not_used", detail: r ? `${r.day} 那期编排时考虑过：被同一事件的其他报道合并，或版面已满` : "过了门槛，还没到编排（下一期会考虑）" };
  }

  const host = hostOf(url);
  const source = matchesHost(host, coveredHosts());
  const stage: MissedStage = source ? "not_collected" : "uncovered";
  const detail = source ? `网站属于信源「${source}」，但这条没出现在它的 feed / 接口里` : `网站 ${host} 不在信源里（信源建议，按 D-006 只记录）`;
  if (opts.rejudge === false) return { ...base, stage, detail };

  // 抓下来，按当前标准判断一次：看系统现在会不会选它
  try {
    const { text, finalUrl } = await fetchText(url, { accept: "text/html", retries: 1 });
    const meta = readDetail(text);
    const { publishedAt, dateOnly } = readPublicationDate(meta.published, "+00:00");
    const probe: Item = {
      id: `manual:${shortHash(norm)}`, sourceId: "manual", sourceName: host, sourceType: "industry_media", tier: "T2",
      url: finalUrl, canonicalUrl: norm, ids: {}, title: meta.title ?? url, summary: meta.description ? truncate(meta.description, 1500) : undefined,
      publishedAt, dateOnly, collectedAt: now.toISOString(), freshness: "fresh",
    };
    const j = await judgeItem(probe);
    return {
      ...base, stage, detail, title: j.writing?.titleZh ?? probe.title,
      rejudge: { verdict: j.prefilter.verdict, avgScore: j.avgScore, threshold: j.threshold, passed: j.passed, why: j.prefilter.verdict === "BLOCK" ? j.prefilter.reason : j.scoreWhy?.[0] },
    };
  } catch (err) {
    return { ...base, stage, detail: `${detail}；抓取或判断失败：${(err as Error).message.slice(0, 120)}` };
  }
}

export function readDiagnoses(): Diagnosis[] {
  return readJsonl<Diagnosis>(paths.diagnoses);
}

/** 处理还没诊断过的“漏了”反馈（tick 每轮调用；没有新反馈时不花钱）。 */
export async function diagnosePending(opts: { now?: Date } = {}): Promise<Diagnosis[]> {
  const done = new Set(readDiagnoses().map((d) => d.eventId));
  const pending = readJsonl<FeedbackEvent>(paths.feedback).filter((e) => e.action === "missed" && e.url && !done.has(e.eventId));
  const out: Diagnosis[] = [];
  for (const e of pending) {
    const d = await diagnoseUrl(e.url!, e.eventId, opts);
    appendJsonl(paths.diagnoses, [d]);
    log.info(`[missed] ${e.url} → ${STAGE_TEXT[d.stage]}${d.rejudge ? `；现在判断：${d.rejudge.verdict} ${d.rejudge.avgScore ?? ""}` : ""}`);
    out.push(d);
  }
  return out;
}

export function describeDiagnosis(d: Diagnosis): string {
  const re = d.rejudge
    ? `\n按现在的标准判断：${d.rejudge.verdict === "BLOCK" ? `预筛会拦下（${d.rejudge.why ?? ""}）` : `${d.rejudge.avgScore} 分，门槛 ${d.rejudge.threshold}，${d.rejudge.passed ? "会入选" : "仍不会入选"}（${d.rejudge.why ?? ""}）`}`
    : "";
  return `${d.title ? `「${d.title}」` : d.url}\n${STAGE_TEXT[d.stage]}：${d.detail}${re}`;
}

export { STAGE_TEXT };
