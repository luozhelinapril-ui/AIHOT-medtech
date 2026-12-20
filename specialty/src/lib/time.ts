// 北京时间与七天滚动窗口。主机时区不参与计算。
const DAY_MS = 86_400_000;
export const BEIJING_OFFSET_MS = 8 * 3600_000;

export function beijingDate(now = new Date()): string {
  return new Date(now.getTime() + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

export function dayOfWeek(day: string): number {
  return new Date(`${day}T00:00:00Z`).getUTCDay();
}

/** 出版期窗口：[issueDate 08:00+08:00 - 7 天, issueDate 08:00+08:00)。 */
export function issueWindow(issueDate: string, days = 7, endAt = "08:00"): { start: string; end: string } {
  const end = Date.parse(`${issueDate}T${endAt}:00+08:00`);
  return { start: new Date(end - days * DAY_MS).toISOString(), end: new Date(end).toISOString() };
}

export function collectRange(day: string): { from: string; to: string } {
  return {
    from: `${day}T00:00:00+08:00`,
    to: `${addDays(day, 1)}T00:00:00+08:00`
  };
}

/**
 * 解析网页上的日期。只接受能确定的绝对日期；相对时间（N 小时前）按采集时刻折算，
 * 并标记 precision=relative，调用方据此决定是否进入正文。
 */
export function parseDateText(raw: string, now = new Date()): { iso: string; precision: "datetime" | "date" | "relative" } | undefined {
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  const absolute = text.match(/(20\d{2})[-/年.](\d{1,2})[-/月.](\d{1,2})日?(?:[ T](\d{1,2}):(\d{2}))?/);
  if (absolute) {
    const [, y, m, d, hh, mm] = absolute;
    const iso = `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}T${(hh ?? "00").padStart(2, "0")}:${mm ?? "00"}:00+08:00`;
    if (Number.isNaN(Date.parse(iso))) return undefined;
    return { iso: new Date(iso).toISOString(), precision: hh ? "datetime" : "date" };
  }
  const rel = text.match(/(\d+)\s*(分钟|小时|天)前/);
  if (rel) {
    const amount = Number(rel[1]) * (rel[2] === "分钟" ? 60_000 : rel[2] === "小时" ? 3600_000 : DAY_MS);
    return { iso: new Date(now.getTime() - amount).toISOString(), precision: "relative" };
  }
  const minutes = text.match(/(\d+)\s*minutes?\s*ago/i);
  if (minutes) return { iso: new Date(now.getTime() - Number(minutes[1]) * 60_000).toISOString(), precision: "relative" };
  const hours = text.match(/(\d+)\s*hours?\s*ago/i);
  if (hours) return { iso: new Date(now.getTime() - Number(hours[1]) * 3600_000).toISOString(), precision: "relative" };
  const days = text.match(/(\d+)\s*days?\s*ago/i);
  if (days) return { iso: new Date(now.getTime() - Number(days[1]) * DAY_MS).toISOString(), precision: "relative" };
  return undefined;
}

/** 从 202411220953231330776.html 这类文件名提取 2024-11-22。 */
export function dateFromFilename(url: string): string | undefined {
  const match = url.match(/(20\d{2})(\d{2})(\d{2})\d{6,}\.html?/);
  if (!match) return undefined;
  return `${match[1]}-${match[2]}-${match[3]}`;
}

export function inRange(iso: string | null, from: string, to: string): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  return t >= Date.parse(from) && t < Date.parse(to);
}

export function withinLastDays(iso: string | null, days: number, now = new Date()): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  return t >= now.getTime() - days * DAY_MS && t <= now.getTime() + DAY_MS;
}
