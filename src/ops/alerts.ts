// 告警：从信源健康、运行记录和模型用量里找出需要人看一眼的问题。
// 内部版顶部和 npm run doctor 共用这一份规则；阈值在 config/ops.json。
import { readFileSync } from "node:fs";
import { loadSelection, loadSources } from "../lib/config.ts";
import { readJsonl } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";
import { addDays, bjDay, daysBetween } from "../lib/time.ts";
import type { HealthRecord } from "../lib/types.ts";
import { todayUsage } from "../judge/llm.ts";
import { recentRuns, type RunRecord } from "./runs.ts";

export interface Alert { level: "error" | "warn"; code: string; message: string }

export interface OpsConfig {
  git: { commit: boolean; push: boolean };
  lockStaleHours: number;
  /** 北京时间这段时间里不自动落地改动（出刊前后） */
  freeze?: { from: string; to: string };
  /** 每周编辑建议：哪一天随日报邮件附上（星期几），另加的日期 */
  weekly?: { weekday: string; extraDays?: string[] };
  alerts: { sourceFailRuns: number; schedulerStaleMinutes: number; budgetWarnRatio: number; judgeFailuresWarn: number };
}

export function loadOps(): OpsConfig {
  return JSON.parse(readFileSync(paths.config("ops.json"), "utf8")) as OpsConfig;
}

const NETWORK_ERROR = /超时|timeout|ECONN|ENOTFOUND|EAI_AGAIN|UND_ERR|socket|network|fetch failed/i;

export function recentHealth(days = 2, today = bjDay()): HealthRecord[] {
  return daysBetween(addDays(today, -(days - 1)), today)
    .flatMap((d) => readJsonl<HealthRecord>(paths.dayFile("health", d)))
    .sort((a, b) => a.at.localeCompare(b.at));
}

/** 从末尾数起，这个信源连续失败了几次。 */
export function consecutiveFailures(rows: HealthRecord[], sourceId: string): number {
  let n = 0;
  for (const r of rows.filter((x) => x.sourceId === sourceId).reverse()) {
    if (r.ok) break;
    n++;
  }
  return n;
}

export interface AlertContext {
  now?: Date;
  /** 编排时传入：本期正文条数、范围内未判断的条数、本次运行的 runId（排除自己，用来判断定时任务是否在跑）。 */
  edition?: { body: number; unjudged: number };
  currentRunId?: string;
}

export function computeAlerts(ctx: AlertContext = {}): Alert[] {
  const now = ctx.now ?? new Date();
  const today = bjDay(now);
  const ops = loadOps().alerts;
  const sel = loadSelection();
  const alerts: Alert[] = [];
  const health = recentHealth(2, today);
  const active = loadSources().filter((s) => s.status === "active");

  // 1. 信源连续失败
  for (const s of active) {
    const n = consecutiveFailures(health, s.id);
    if (n >= ops.sourceFailRuns) {
      const last = [...health].reverse().find((h) => h.sourceId === s.id && h.errors.length)?.errors[0] ?? "";
      alerts.push({ level: "error", code: "source_failing", message: `信源 ${s.name} 连续 ${n} 次采集失败：${last.slice(0, 120)}` });
    }
  }

  // 2. 最近一轮采集里，所有海外信源都是网络错误 → 代理多半断了
  const lastRunId = health.at(-1)?.runId;
  if (lastRunId) {
    const lastRound = health.filter((h) => h.runId === lastRunId && active.some((s) => s.id === h.sourceId));
    if (lastRound.length > 0 && lastRound.every((h) => !h.ok && h.errors.some((e) => NETWORK_ERROR.test(e)))) {
      alerts.push({ level: "error", code: "network_down", message: "最近一轮采集所有信源都连不上：代理可能断开或没开（检查 .env 的 HTTPS_PROXY 和代理工具）" });
    }
  }

  // 3. 判断被预算或模型配置打断；判断失败条数
  const runs = recentRuns(2, today).filter((r) => now.getTime() - new Date(r.startedAt).getTime() <= 24 * 3600_000);
  const judgeSteps = runs.flatMap((r) => r.steps.filter((s) => s.name === "judge"));
  const stopped = judgeSteps.map((s) => s.summary?.stoppedBy).filter((x): x is string => typeof x === "string" && x.length > 0);
  if (stopped.length) alerts.push({ level: "error", code: "judge_stopped", message: `判断提前停止（24 小时内 ${stopped.length} 次）：${stopped.at(-1)}` });
  const failures = judgeSteps.reduce((a, s) => a + (Number(s.summary?.failures) || 0), 0);
  if (failures >= ops.judgeFailuresWarn) alerts.push({ level: "warn", code: "judge_failures", message: `24 小时内有 ${failures} 次单条判断失败（会自动重试；持续出现请看日志）` });
  const failedSteps = runs.flatMap((r) => r.steps.filter((s) => !s.ok).map((s) => `${s.name}：${s.error}`));
  if (failedSteps.length) alerts.push({ level: "error", code: "step_failed", message: `24 小时内有 ${failedSteps.length} 个运行步骤出错，最近一次：${failedSteps.at(-1)}` });

  // 4. 预算接近上限
  const usage = todayUsage(today);
  const ratio = Math.max(usage.calls / sel.budget.maxLlmCallsPerDay, usage.costCny / sel.budget.maxCostPerDayCny);
  if (ratio >= ops.budgetWarnRatio) {
    alerts.push({ level: "warn", code: "budget_high", message: `今天的模型用量已到上限的 ${Math.round(ratio * 100)}%（${usage.calls} 次、约 ${usage.costCny.toFixed(2)} 元）` });
  }

  // 5. 定时任务是否在跑：上一次运行（不算这一次）距今多久
  const previous = runs.filter((r) => r.runId !== ctx.currentRunId).at(-1) ?? recentRuns(7, today).filter((r) => r.runId !== ctx.currentRunId).at(-1);
  if (!previous) {
    alerts.push({ level: "warn", code: "no_runs", message: "还没有任何运行记录：定时任务可能没装（zsh ops/install-launchd.sh）" });
  } else {
    const minutes = (now.getTime() - new Date(previous.startedAt).getTime()) / 60_000;
    if (minutes > ops.schedulerStaleMinutes) {
      alerts.push({ level: "warn", code: "scheduler_stale", message: `上一次运行是 ${Math.round(minutes / 60 * 10) / 10} 小时前（${previous.cmd}）：定时任务可能没在跑，或 Mac Mini 休眠过` });
    }
  }

  // 6. 版面
  if (ctx.edition) {
    if (ctx.edition.unjudged > 0) alerts.push({ level: "warn", code: "unjudged", message: `本期范围内有 ${ctx.edition.unjudged} 条没判断（超过信源每日上限，或判断失败）` });
    if (ctx.edition.body < sel.report.headline + sel.report.bodyMin) {
      alerts.push({ level: "warn", code: "thin_edition", message: `本期正文（含头条）只有 ${ctx.edition.body} 条，少于 ${sel.report.headline + sel.report.bodyMin} 条` });
    }
  }
  return alerts;
}

export function lastRun(): RunRecord | undefined {
  return recentRuns(7).at(-1);
}
