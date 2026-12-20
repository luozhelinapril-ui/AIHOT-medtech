// 北京时间相关的日期计算。日报的“一天”、归档文件的日期都按北京时间。
// 不依赖运行机器的时区：Mac Mini 在美西，日期也要按北京算。

export const BJ_OFFSET_MS = 8 * 3600_000;

/** 某一时刻在北京时间是哪一天：YYYY-MM-DD。 */
export function bjDay(at: Date = new Date()): string {
  return new Date(at.getTime() + BJ_OFFSET_MS).toISOString().slice(0, 10);
}

/** 某一时刻在北京时间的时分：HH:MM。 */
export function bjClock(at: Date = new Date()): string {
  return new Date(at.getTime() + BJ_OFFSET_MS).toISOString().slice(11, 16);
}

/** 北京时间 day 当天 hh:mm 对应的时刻。 */
export function bjAt(day: string, hhmm: string): Date {
  return new Date(`${day}T${hhmm}:00+08:00`);
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 北京日期的星期编号，周日为 0。 */
export function weekday(day: string): number {
  return new Date(day + "T00:00:00Z").getUTCDay();
}

/** 从 from 到 to（含）的每一天。 */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
export function bjWeekday(day: string): string {
  return `星期${WEEKDAYS[new Date(`${day}T12:00:00+08:00`).getUTCDay()]}`;
}
