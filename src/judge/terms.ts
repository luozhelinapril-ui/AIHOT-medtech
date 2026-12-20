// 术语台账：每条判断抽出的自由术语都记一笔，用于“术语涌现”（D-010）。
// 每周统计 8 周滚动窗口内的频次与信源类型数，达到阈值的写进《编辑建议》，由 ZL 决定收录或忽略。
import { appendJsonl, readJsonl } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";
import { loadWatchlist } from "../lib/config.ts";
import { collapse } from "../lib/text.ts";

export interface TermRow { day: string; term: string; itemId: string; sourceType: string }

export const normTerm = (t: string) => collapse(t).toLowerCase();

export function recordTerms(rows: TermRow[]) {
  appendJsonl(paths.termsLedger, rows.filter((r) => normTerm(r.term)));
}

/** 已知术语：关注词表 + 台账里出现最多的若干个（给结构化提示词，鼓励复用、减少同义词漂移）。 */
export function knownTerms(limit = 150): string[] {
  const wl = loadWatchlist();
  const muted = new Set(wl.muted.map(normTerm));
  const counts = new Map<string, { term: string; n: number }>();
  for (const r of readJsonl<TermRow>(paths.termsLedger)) {
    const k = normTerm(r.term);
    if (muted.has(k)) continue;
    const c = counts.get(k) ?? { term: r.term, n: 0 };
    c.n++;
    counts.set(k, c);
  }
  const fromLedger = [...counts.values()].sort((a, b) => b.n - a.n).slice(0, limit).map((c) => c.term);
  const fromWatchlist = wl.terms.map((t) => t.term);
  return [...new Set([...fromWatchlist, ...fromLedger])];
}

/** 达到 D3 阈值的术语：windowDays 天内出现 ≥ minCount 次，且覆盖 ≥ minSourceTypes 种信源类型。 */
export function emergingTerms(today: string, opts = { windowDays: 56, minCount: 10, minSourceTypes: 2 }) {
  const wl = loadWatchlist();
  const known = new Set([...wl.terms.flatMap((t) => [t.term, ...t.synonyms]), ...wl.muted].map(normTerm));
  const from = new Date(new Date(`${today}T00:00:00Z`).getTime() - opts.windowDays * 86_400_000).toISOString().slice(0, 10);
  const stats = new Map<string, { term: string; count: number; sourceTypes: Set<string>; lastDay: string }>();
  for (const r of readJsonl<TermRow>(paths.termsLedger)) {
    if (r.day < from || r.day > today) continue;
    const k = normTerm(r.term);
    if (known.has(k)) continue;
    const s = stats.get(k) ?? { term: r.term, count: 0, sourceTypes: new Set<string>(), lastDay: r.day };
    s.count++;
    s.sourceTypes.add(r.sourceType);
    if (r.day > s.lastDay) s.lastDay = r.day;
    stats.set(k, s);
  }
  return [...stats.values()]
    .filter((s) => s.count >= opts.minCount && s.sourceTypes.size >= opts.minSourceTypes)
    .sort((a, b) => b.count - a.count)
    .map((s) => ({ term: s.term, count: s.count, sourceTypes: [...s.sourceTypes], lastDay: s.lastDay }));
}
