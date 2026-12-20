// 出刊范围：哪些条目属于“下一期”。判断（只判断会进下一期的条目）和编排共用这一份规则（D-013）。
//
// 日常（上一期在 catchUpHours 内出过刊）：
//   ① 上一期出刊之后才第一次采集到的条目（collectedAt > 上一期 generatedAt），并且
//   ② 确实是新的：有具体时刻的，发布时间 ≥ 上一期出刊 − startGraceHours；
//      只有日期的（CT.gov、PubMed），日期 ≥ 上一期出刊那天（UTC）− dateOnlyGraceDays。
// 补追期（第一期，或距上一期超过 catchUpHours）：采集与发布都最多往前追 catchUpHours。
//
// 不重复：每条只在它第一次被采集到之后的那一期出现；不漏：出刊前最后一轮采集到的也算。
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { loadSelection } from "../lib/config.ts";
import { paths } from "../lib/paths.ts";
import { addDays, bjDay, daysBetween, weekday } from "../lib/time.ts";
import type { Item } from "../lib/types.ts";

export interface Scope {
  mode: "daily" | "catch_up";
  prevDay: string | null;
  prevCutoff: string | null;     // 上一期的出刊时刻
  discoveryFrom: string;         // 采集时刻须晚于它
  timedFrom: string;             // 有具体时刻的条目，发布时间须不早于它
  dateFrom: string;              // 只有日期的条目，日期须不早于它（YYYY-MM-DD）
  until: string;                 // 编排的这一刻
}

/** 已出的各期：日期与出刊时刻，按日期升序。 */
export function listEditions(): Array<{ day: string; generatedAt: string }> {
  const root = join(paths.root, "daily-feed");
  if (!existsSync(root)) return [];
  const out: Array<{ day: string; generatedAt: string }> = [];
  for (const year of readdirSync(root).filter((d) => /^\d{4}$/.test(d))) {
    for (const f of readdirSync(join(root, year)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))) {
      try {
        const ed = JSON.parse(readFileSync(join(root, year, f), "utf8")) as { day: string; generatedAt: string };
        out.push({ day: ed.day, generatedAt: ed.generatedAt });
      } catch {
        // 坏文件不影响判断上一期是哪一期
      }
    }
  }
  return out.sort((a, b) => a.day.localeCompare(b.day));
}

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

/**
 * 下一期的范围。beforeDay：编排第 beforeDay 期时，上一期是它之前最近的一期；
 * 不传（判断阶段）：上一期是已出的最新一期。
 */
export function editionScope(now: Date, beforeDay?: string): Scope {
  const { weekdays, draftOnlyDays, startGraceHours = 6, dateOnlyGraceDays = 1, catchUpHours = 72 } = loadSelection().edition;
  const prev = listEditions().filter((e) => !draftOnlyDays.includes(e.day) && (!beforeDay || e.day < beforeDay)).at(-1) ?? null;
  const nowMs = now.getTime();
  const prevMs = prev ? new Date(prev.generatedAt).getTime() : null;
  const catchUpFrom = nowMs - catchUpHours * 3600_000;
  const day = beforeDay ?? bjDay(now);
  // 周一稍晚出刊也应接续周五。若中间漏了应出刊的一天，仍按补追上限处理。
  const priorDays = daysBetween(addDays(day, -7), addDays(day, -1));
  const previousScheduledDay = priorDays.reverse().find((d) => weekdays.includes(weekday(d)));
  const plannedBreak = prev && prev.day === previousScheduledDay && prev.day < addDays(day, -1);
  if (prevMs === null || (prevMs < catchUpFrom && !plannedBreak)) {
    return {
      mode: "catch_up", prevDay: prev?.day ?? null, prevCutoff: prev?.generatedAt ?? null,
      discoveryFrom: new Date(Math.max(catchUpFrom, prevMs ?? 0)).toISOString(),
      timedFrom: new Date(catchUpFrom).toISOString(),
      dateFrom: utcDay(catchUpFrom),
      until: now.toISOString(),
    };
  }
  return {
    mode: "daily", prevDay: prev!.day, prevCutoff: prev!.generatedAt,
    discoveryFrom: prev!.generatedAt,
    timedFrom: new Date(prevMs - startGraceHours * 3600_000).toISOString(),
    dateFrom: utcDay(prevMs - dateOnlyGraceDays * 86_400_000),
    until: now.toISOString(),
  };
}

export function inScope(item: Pick<Item, "collectedAt" | "publishedAt" | "dateOnly">, s: Scope): boolean {
  if (!(item.collectedAt > s.discoveryFrom && item.collectedAt <= s.until)) return false;
  if (!item.publishedAt) return false;
  return item.dateOnly ? item.publishedAt.slice(0, 10) >= s.dateFrom : item.publishedAt >= s.timedFrom;
}

/** 给人看的一句话描述。 */
export function describeScope(s: Scope, fmt: (iso: string) => string): string {
  if (s.mode === "catch_up") {
    return s.prevCutoff
      ? `补追期：距上一期（${s.prevDay}）超过补追上限，本期收录 ${fmt(s.discoveryFrom)} 之后新采集、近期发布的条目`
      : `补追期（第一期）：收录 ${fmt(s.discoveryFrom)} 之后新采集、近期发布的条目`;
  }
  return `收录上一期（${s.prevDay}，${fmt(s.prevCutoff!)} 出刊）之后新采集到的条目`;
}
