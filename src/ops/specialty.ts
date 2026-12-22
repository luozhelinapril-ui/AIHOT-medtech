import { join } from "node:path";
import { paths } from "../lib/paths.ts";
import { readJson, writeJson } from "../lib/jsonl.ts";
import { bjClock, bjDay } from "../lib/time.ts";
import { hasIssue, production, readSpecialty, runSpecialty, schedule, usesThreePart } from "../lib/specialty.ts";
import { needsDraft, publishDraft, publishRow } from "../publish/index.ts";
import { noteRun, step } from "./runs.ts";

type State = { slot?: string; attempts?: number; prepared?: string };
const stateFile = (day: string) => join(paths.root, "specialty/data/state/scheduler", day + ".json");

export async function specialtyTick(now: Date, backup: (day: string) => void, run = runSpecialty, currentTime = () => new Date()): Promise<void> {
  const day = bjDay(now), clock = bjClock(now);
  const { topic, cutoff } = schedule(day);
  const { prepareAt, maxGenerationAttempts } = production();
  const file = stateFile(day);
  const state = readJson<State>(file, {});
  if (publishRow(day)?.status === "drafted") return noteRun("当天已放草稿");
  if (!topic || clock < cutoff) {
    const slot = topic ? prepareAt.filter(t => t <= clock).at(-1) : clock >= cutoff ? cutoff : undefined;
    if (!slot || state.slot === slot || hasIssue(day)) return noteRun("专科等待下一轮");
    await step("specialty-prepare", () => run(day, topic ? "prepare" : "weekend"));
    const finished = currentTime();
    writeJson(file, { slot, prepared: finished.toISOString() });
    if (topic && bjDay(finished) === day && bjClock(finished) >= cutoff) {
      return specialtyTick(finished, backup, run, currentTime);
    }
    return;
  }
  const generate = !hasIssue(day);
  if (generate) {
    if ((state.attempts ?? 0) >= maxGenerationAttempts) return noteRun("专科生成已达重试上限，请检查运行记录");
    // 晨间已完成采集与核验时直接排版。漏跑或前次未能出稿时走完整流程。
    const mode = state.slot === prepareAt.at(-1) && !state.attempts ? "compose" : "daily";
    writeJson(file, { ...state, attempts: (state.attempts ?? 0) + 1 });
    await step("specialty-" + mode, async () => {
      await run(day, mode);
      return readSpecialty(day);
    }, { summarize: issue => ({ day, topic, highlights: issue.stories.length, sections: issue.overview, health: issue.health }) });
  }
  const draft = needsDraft(day);
  try {
    if (draft) await step("specialty-draft", async () => {
      const row = await publishDraft(day);
      if (row.status !== "drafted") throw new Error(row.lastError ?? "专科草稿失败");
    });
    else noteRun("专科本轮无需投递");
  } finally {
    if (generate || draft) backup(day);
  }
}

export function specialtyStatus(day: string) {
  const { name, cutoff } = schedule(day);
  const state = readJson<State>(stateFile(day), {});
  const ledger = readJson<{calls: number; estimatedCny?: number} | null>(
    join(paths.root, "specialty/data/state/budget", day + ".json"), null);
  const health = readJson<{sources: {sourceId: string; status: string}[]} | null>(
    join(paths.root, "specialty/data/health", day, "latest.json"), null);
  const failed = health?.sources.filter(s => !["ok", "no_update"].includes(s.status)).map(s => s.sourceId);
  const row = publishRow(day);
  const issue = hasIssue(day) ? readSpecialty(day) : null;
  const from = production().threePartFrom;
  const three = issue ? !!issue.overview : usesThreePart(day);
  return [
    `${three ? "三段式" : "专科②"} ${day} ${name ? name + " · 北京时间 " + cutoff + " 截稿" : "周末仅采集和判断"}`,
    ...(from && day < from ? [`北京时间 ${from} 起启用三段式`] : []),
    `最近预处理：${state.prepared ?? "暂无"}，出刊尝试 ${state.attempts ?? 0} 次`,
    issue ? `已出刊，${issue.overview || "精选 " + issue.stories.length + " 条"}，覆盖状态 ${issue.health}` : "暂无定稿",
    health ? `信源 ${health.sources.length} 个，异常：${failed?.join("、") || "无"}` : "当天暂无采集记录",
    `模型调用 ${ledger?.calls ?? 0} 次，估算 ${(ledger?.estimatedCny ?? 0).toFixed(2)} 元`,
    `公众号草稿：${row?.status ?? "未放"}${row?.lastError ? " · " + row.lastError.split("\n")[0] : ""}`
  ].join("\n");
}
