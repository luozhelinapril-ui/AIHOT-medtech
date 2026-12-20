import { highlights } from "../compose/highlights.ts";
import { businessEvent } from "../judge/prefilter.ts";
// 已知漏报用例与整周出版去向。只读归档，不调用模型。
import type { BuildResult, Candidate } from "../compose/index.ts";
import type { LoadedConfig } from "../lib/config.ts";
import type { Item } from "../lib/types.ts";
import { dailyWindows, placement } from "../compose/daily.ts";
import { inRange } from "../lib/time.ts";
import { sha256, stableStringify } from "../lib/fsx.ts";

const counts = (values: string[]) => {
  const result: Record<string, number> = {};
  for (const key of values) result[key] = (result[key] ?? 0) + 1;
  return result;
};

function rejected(c: Candidate): string {
  if (c.status !== "judged") return c.status;
  if (c.judgment.prefilter?.verdict === "BLOCK") return "预筛";
  if (/证据|引文|数字|无原文|错写|写成|矛盾/.test(c.failure ?? "")) return "事实核验";
  if (/不相关/.test(c.failure ?? "")) return "相关性";
  if (c.score < c.threshold) return "低分";
  if (!c.accepted || c.failure) return "待核";
  if (!c.writing.titleZh || !c.writing.summaryZh || !c.writing.whyItMatters) return "写作不完整";
  return "未入选";
}

export function traceReplay(result: BuildResult, config: LoadedConfig, baseline: Array<{ itemId: string; label: string }> = []) {
  const candidates = new Map(result.candidates.map(c => [c.itemId, c]));
  const archive = new Map<string, Item>();
  for (const c of candidates.values()) if (c.raw) archive.set(c.itemId, c.raw);
  for (const item of result.unjudged ?? []) archive.set(item.id, item);
  const published = result.editions.flatMap(e => e.items.map(item => ({ ...item, issueDate: e.issueDate })));
  const eventOf = new Map(result.events.flatMap(e => e.itemIds.map(id => [id, e.eventId] as const)));
  for (const [id, event] of Object.entries(result.mergedEvents ?? {})) eventOf.set(id, event);
  const ids = [...new Set([...candidates.keys(), ...archive.keys(), ...baseline.map(item => item.itemId)])].sort();
  const trace = ids.map(id => {
    const c = candidates.get(id);
    const raw = archive.get(id);
    const firstSeen = raw?.firstSeenAt ?? raw?.collectedAt;
    const publishedAt = c?.publishedAt ?? raw?.publishedAt;
    const editions = result.editions.filter(e => inRange(publishedAt ?? null, e.windowStart, e.windowEnd));
    const eligible = c && editions.filter(e => placement(c, e.issueDate, e.topicId, config));
    const item = published.find(item => item.itemId === id);
    const related = published.find(item => item.eventId === eventOf.get(id));
    const status = item ? "已刊" : related ? "已归并" : !raw && !c ? "未采" : !publishedAt ? "日期缺失"
      : !editions.length ? "窗口外" : !c ? "未判" : !eligible?.length ? "不在对应栏目窗口" : rejected(c);
    const firstGlobal = editions.find(e => {
      const { global } = dailyWindows(e.issueDate, config);
      return inRange(publishedAt ?? null, global.start, global.end);
    });
    return { itemId: id, indexAt: raw?.extra?.indexAt, type: c?.structure.eventType, market: item?.market ?? c?.market,
      marketSource: item?.marketSource, highlighted: result.editions.some(e => e.highlightIds?.includes(id)), title: c?.title ?? raw?.title, source: c?.sourceId ?? raw?.sourceId, url: c?.url ?? raw?.url,
      publishedAt, firstSeen, precision: raw?.datePrecision, reconstruction: Boolean(raw?.extra?.reconstruction),
      originalHash: raw ? sha256(stableStringify(raw)) : undefined, topics: c?.topicIds, score: c?.score, threshold: c?.threshold,
      evidenceSupported: c?.judgment.evidenceSupported, judgedAt: c?.judgment.judgedAt, status, reason: c?.failure,
      firstGlobalWindow: firstGlobal?.issueDate, firstEligible: eligible?.[0]?.issueDate,
      firstAppearance: (item ?? related)?.issueDate, eventId: eventOf.get(id), mergedInto: item ? undefined : related?.itemId,
      section: (item ?? related)?.placement, lateArchive: item?.late, seenAfterCutoff: firstSeen && firstGlobal ? Date.parse(firstSeen) >= Date.parse(firstGlobal.windowEnd) : undefined };
  });
  // 专题与市场统计以事件为单位，版本变化只增加刊出条数。
  const independent = [...new Map(published.map(item => [item.eventId, item])).values()];
  const visible = result.editions.flatMap(highlights);
  const depth = config.selection.report.mobile.depth;
  const summary = {
    business: { candidates: result.candidates.filter(c => businessEvent(c.structure.eventType)).length,
      independent: independent.filter(i => businessEvent(i.eventType)).length,
      featured: new Set(visible.filter(i => businessEvent(i.eventType)).map(i => i.eventId)).size,
      events: independent.filter(i => businessEvent(i.eventType)).map(i => ({ id: i.itemId, title: i.title, market: i.market, url: i.url })) },
    mobile: result.editions.map(e => {
      const top = highlights(e);
      const visibleChars = top.reduce((sum, i) => sum + Array.from((i.brief?.title ?? i.title) + (i.brief?.body ?? "")).length, 0);
      return { date: e.issueDate, total: e.items.length, planned: e.briefCandidateIds?.length, visible: top.length,
        extracts: top.filter(i => i.brief?.mode === "extract").length, visibleChars,
        ...(depth && { verified: e.briefCandidateIds?.filter(id => result.verifiedIds?.has(id)).length,
          withAdditionalSource: top.filter(i => i.brief?.review?.primary).length,
          belowTarget: top.length < depth.targetStories || visibleChars < depth.minIssueChars }),
        safety: e.items.filter(i => i.eventType === "recall_safety").length };
    }),
    marketBasis: counts(independent.map(i => i.market?.basis ?? "未知")),
    published: published.length, independentEvents: new Set(published.map(item => item.eventId)).size,
    lateArchive: published.filter(item => item.late).length, reconstructed: published.filter(item => item.reconstruction).length, weekend: published.filter(item => item.weekend).length,
    independentByCategory: counts(independent.map(item => {
      if (businessEvent(item.eventType)) return "商业资本";
      if (item.section === "regulatory" || item.eventType === "product_launch") return "产品监管";
      return item.placement === "frontier" ? "前沿" : "临床与研究";
    })),
    independentByRegion: counts(independent.map(item => item.region ?? "未知")),
    bySection: counts(published.map(item => item.placement ?? "未分类")),
    byType: counts(published.map(item => item.eventType ?? "未知")), bySource: counts(published.map(item => item.sourceId)),
    bySpecialty: counts(published.map(item => item.specialties[0] ?? "未知")), byRegion: counts(published.map(item => item.region ?? "未知")),
    outcomes: counts(trace.map(item => item.status)), baseline: baseline.map(b => ({ label: b.label, ...trace.find(item => item.itemId === b.itemId) }))
  };
  return { summary, trace };
}
