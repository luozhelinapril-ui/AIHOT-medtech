// 专科 CLI 在子进程内切换工作目录。根目录只读取交接记录和核验过的稿件。
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Calendar, Edition } from "../../specialty/src/lib/types.ts";
import { sha256 } from "./ids.ts";
import { readJson } from "./jsonl.ts";
import { paths } from "./paths.ts";
import { weekday } from "./time.ts";

const base = join(paths.root, "specialty");
type Production = { specialtyFrom: string | null; threePartFrom?: string | null; prepareAt: string[]; maxGenerationAttempts: number };
export function production() {
  const cfg: Production = JSON.parse(readFileSync(paths.config("production.json"), "utf8"));
  if (cfg.specialtyFrom !== null && (!/^\d{4}-\d\d-\d\d$/.test(cfg.specialtyFrom) ||
    !cfg.prepareAt?.length || !cfg.prepareAt.every((t, i) => (!i || t > cfg.prepareAt[i-1]) && /^([01]\d|2[0-3]):[0-5]\d$/.test(t)) ||
    !Number.isInteger(cfg.maxGenerationAttempts) || cfg.maxGenerationAttempts < 1)) throw new Error("生产排期配置无效");
  const start = cfg.threePartFrom;
  if (start != null && (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !Number.isFinite(Date.parse(start)) ||
      new Date(start).toISOString().slice(0, 10) !== start || (cfg.specialtyFrom && start < cfg.specialtyFrom))) {
    throw new Error("三段式生效日期无效");
  }
  return cfg;
}
const marker = (day: string) => join(base, "data", "state", "issues", day + ".json");
export const hasIssue = (day: string) => existsSync(marker(day));
export function isSpecialty(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day) throw new Error("期次日期无效");
  const from = production().specialtyFrom;
  return hasIssue(day) || (!!from && day >= from);
}
export function usesThreePart(day: string) {
  const from = production().threePartFrom;
  return !!from && day >= from;
}
function readCalendar(): Calendar {
  return JSON.parse(readFileSync(join(base, "config/calendar.json"), "utf8"));
}
export function schedule(day: string) {
  const calendar = readCalendar();
  const topic = calendar.weekdays[String(weekday(day))];
  if (calendar.timezone !== "Asia/Shanghai" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(calendar.window.endAt) ||
      production().prepareAt.at(-1)! >= calendar.window.endAt ||
      (weekday(day) % 6 !== 0 && !calendar.topics[topic])) throw new Error("专科日历与预处理时间不匹配");
  return { topic, name: calendar.topics[topic]?.name, cutoff: calendar.window.endAt };
}

export function readSpecialty(day: string) {
  const ref = readJson<{dir: string; issueId: string} | null>(marker(day), null);
  if (!ref || !/^\d{4}-\d{2}-\d{2}__\w+$/.test(ref.issueId) || !ref.issueId.startsWith(day + "__") ||
      !(ref.dir === ref.issueId || (ref.dir.startsWith(ref.issueId + "__rev-") && /^[\w-]+$/.test(ref.dir)))) {
    throw new Error(day + " 专科版尚未完成交接");
  }
  const dir = join(base, "daily-feed", day.slice(0, 4), ref.dir);
  const complete = JSON.parse(readFileSync(join(dir, "complete.json"), "utf8"));
  const raw = readFileSync(join(dir, ref.issueId + ".json"), "utf8");
  const ed: Edition = JSON.parse(raw);
  if (sha256(raw.trimEnd()) !== complete.hashes.json || ed.issueId !== ref.issueId || complete.issueId !== ed.issueId ||
      ed.issueDate !== day || ed.replay || ed.runMode !== "live" || ed.contentStatus !== "ready" || !ed.highlightIds?.length ||
      new Set(ed.highlightIds).size !== ed.highlightIds.length) throw new Error("专科定稿完整性检查失败");
  const three = ed.layout === "three-part";
  const sections = three ? ed.sections : [];
  if ((usesThreePart(day) && !three) || (three && (
    sections.map(s => s.id).join(",") !== "general,specialty,flash" ||
    JSON.stringify(sections.flatMap(s => s.itemIds)) !== JSON.stringify(ed.highlightIds) ||
    JSON.stringify(ed.flash.map(f => f.itemId)) !== JSON.stringify(sections[2].itemIds)
  ))) throw new Error("三段式栏目与定稿不匹配");
  const overview = sections.filter(s => s.itemIds.length).map(s => s.name + " " + s.itemIds.length + " 条").join(" · ");
  const stories = ed.highlightIds.map((id, i) => {
    const item = ed.items.find(x => x.itemId === id);
    const b = item?.brief;
    if (!item || !b?.title || !b.body || b.mode !== "judged" || !b.review?.digest ||
        b.review.paragraphs.join("") !== b.body) throw new Error("专科精选缺少核验记录");
    const section = sections.find(s => s.itemIds.includes(id));
    const heading = section?.itemIds[0] === id ? section.name + (section.id === "specialty" ? "｜" + ed.topicName : "") : undefined;
    return { n: i + 1, heading, section: section?.id, itemId: id, url: item.url, source: item.sourceName, avgScore: item.score,
      titleZh: b.title, paragraphs: b.review.paragraphs, primary: b.review.primary, late: item.late, reconstruction: item.reconstruction };
  });
  const calendar = three ? readCalendar() : undefined;
  const rotation = calendar && Array.from("一二三四五", (label, i) =>
    "周" + label + " " + calendar.topics[calendar.weekdays[String(i + 1)]].name);
  return { day, overview, rotation, topic: ed.topicName, health: ed.healthStatus, stories };
}
export type SpecialtyIssue = ReturnType<typeof readSpecialty>;

export async function runSpecialty(day: string, mode: "prepare" | "daily" | "compose" | "weekend") {
  const command = mode === "compose" ? "compose" : "daily";
  const options = mode === "prepare" ? ["--prepare-only"] : mode === "weekend" ? [] : ["--production"];
  if (mode !== "weekend" && usesThreePart(day)) options.push("--three-part");
  try {
    await promisify(execFile)(process.execPath, ["--use-env-proxy", "src/run.ts", command, "--date", day, "--json", ...options],
      { cwd: base });
  } catch (error) {
    const reason = (error as {stderr?: string}).stderr?.split("\n").find(line => /^\w*Error:/.test(line));
    throw new Error("专科 " + mode + " 失败：" + (reason ?? "请检查专科运行记录"));
  }
}
