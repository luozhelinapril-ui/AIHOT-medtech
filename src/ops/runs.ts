// 运行记录：每次命令（包括“无事可做”的 tick）都追加一条到 data/runs/YYYY/MM/<北京日期>.jsonl。
// 用途：确认定时任务确实在跑（doctor、告警）、事后追查哪一步失败、统计每一步的耗时。
import { appendJsonl, readJsonl } from "../lib/jsonl.ts";
import { log } from "../lib/log.ts";
import { paths } from "../lib/paths.ts";
import { addDays, bjDay, daysBetween } from "../lib/time.ts";

export interface StepRecord { name: string; ok: boolean; ms: number; summary?: Record<string, unknown>; error?: string }
export interface RunRecord {
  runId: string;
  cmd: string;
  pid: number;
  startedAt: string;
  endedAt: string;
  ms: number;
  ok: boolean;
  steps: StepRecord[];
  note?: string;           // 例如“无事可做：今天这期已出，距上次采集 40 分钟”
  error?: string;
}

let current: RunRecord | null = null;

/** 记录一次命令的运行。异常照常抛出，但运行记录一定会写下。 */
export async function recordRun<T>(cmd: string, fn: () => Promise<T>): Promise<T> {
  const started = new Date();
  current = { runId: `${cmd}-${started.toISOString()}`, cmd, pid: process.pid, startedAt: started.toISOString(), endedAt: "", ms: 0, ok: true, steps: [] };
  const run = current;
  try {
    return await fn();
  } catch (err) {
    run.ok = false;
    run.error = (err as Error).message.split("\n")[0];
    throw err;
  } finally {
    const ended = new Date();
    run.endedAt = ended.toISOString();
    run.ms = ended.getTime() - started.getTime();
    if (run.steps.some((s) => !s.ok)) run.ok = false;
    appendJsonl(paths.dayFile("runs", bjDay(started)), [run]);
    current = null;
  }
}

/**
 * 运行其中一步。onError=continue 时，这一步失败只记录、不中断后面的步骤（例如采集失败也要照常出刊）。
 * summarize 把这一步的返回值压缩成几项数字，写进运行记录。
 */
export async function step<T>(name: string, fn: () => Promise<T>, opts: { onError?: "throw" | "continue"; summarize?: (r: T) => Record<string, unknown> } = {}): Promise<T | undefined> {
  const t0 = Date.now();
  try {
    const r = await fn();
    current?.steps.push({ name, ok: true, ms: Date.now() - t0, summary: opts.summarize?.(r) });
    return r;
  } catch (err) {
    const message = (err as Error).message.split("\n")[0];
    current?.steps.push({ name, ok: false, ms: Date.now() - t0, error: message });
    if (opts.onError === "continue") {
      log.error(`[${name}] 失败，继续后面的步骤：${message}`);
      return undefined;
    }
    throw err;
  }
}

/** 给当前这次运行加一句说明。 */
export function noteRun(note: string) {
  if (current) current.note = current.note ? `${current.note}；${note}` : note;
}

/** 最近几天的运行记录，按开始时间升序。 */
export function recentRuns(days = 2, today = bjDay()): RunRecord[] {
  return daysBetween(addDays(today, -(days - 1)), today)
    .flatMap((d) => readJsonl<RunRecord>(paths.dayFile("runs", d)))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}
