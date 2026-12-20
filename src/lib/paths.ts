// 项目内所有路径集中在这里，其他模块不自己拼路径。
import { fileURLToPath } from "node:url";
import { join } from "node:path";

export const ROOT = process.env.AIHOT_MEDTECH_ROOT ?? fileURLToPath(new URL("../../", import.meta.url));

export const paths = {
  root: ROOT,
  config: (name: string) => join(ROOT, "config", name),
  prompt: (name: string) => join(ROOT, "prompts", name),
  /** data/<kind>/YYYY/MM/YYYY-MM-DD.jsonl */
  dayFile: (kind: "raw" | "judged" | "health" | "llm-usage" | "runs", day: string) =>
    join(ROOT, "data", kind, day.slice(0, 4), day.slice(5, 7), `${day}.jsonl`),
  dataDir: (kind: string) => join(ROOT, "data", kind),
  state: (name: string) => join(ROOT, "data", "state", name),
  feedback: join(ROOT, "data", "feedback", "judgments.jsonl"),
  diagnoses: join(ROOT, "data", "feedback", "diagnoses.jsonl"),
  /** W6 拍板：ZL 对“待你决定”各项的同意 / 不同意（只追加） */
  decisions: join(ROOT, "data", "feedback", "decisions.jsonl"),
  /** W3.2 开发记录：每一波的一两句说明，下一封日报邮件里列出（只追加） */
  notes: join(ROOT, "data", "notes", "changes.jsonl"),
  /** 内部报告：daily-feed/internal/<kind>/<日期>.md（weekly 编辑建议、efficiency 检索效率） */
  internalReport: (kind: string, day: string) => join(ROOT, "daily-feed", "internal", kind, `${day}.md`),
  /** W4 评测：data/eval/（评测样本、取回的材料、每次评测的打分）；报告在 daily-feed/internal/eval/ */
  evalFile: (name: string) => join(ROOT, "data", "eval", name),
  evalReport: (day: string) => join(ROOT, "daily-feed", "internal", "eval", `${day}.md`),
  termsLedger: join(ROOT, "data", "terms", "ledger.jsonl"),
  dailyFeed: (day: string, ext: "json" | "md") => join(ROOT, "daily-feed", day.slice(0, 4), `${day}.${ext}`),
  dailyInternal: (day: string) => join(ROOT, "daily-feed", "internal", `${day}.md`),
  cache: (...parts: string[]) => join(ROOT, ".cache", ...parts),
  logs: join(ROOT, "ops", "logs"),
};
