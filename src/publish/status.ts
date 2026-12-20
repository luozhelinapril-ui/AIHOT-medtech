// 日报邮件末尾的“系统状况”（W3.2）：ZL 不用打开电脑，看邮件就知道系统是否正常。
// 纯读取：本期 JSON、信源健康、模型用量、评测状态、待决定事项、开发记录。不调模型、不访问网络。
import { existsSync, readFileSync } from "node:fs";
import type { Edition } from "../compose/index.ts";
import { loadSources } from "../lib/config.ts";
import { readJson } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";
import { addDays, bjClock, bjDay } from "../lib/time.ts";
import { todayUsage } from "../judge/llm.ts";
import { consecutiveFailures, recentHealth } from "../ops/alerts.ts";
import { notesSince } from "../ops/notes.ts";
import { allProposals, openProposals } from "../feedback/proposals.ts";
import { inboxStatus } from "../feedback/email-reply.ts";

export interface StatusBlock { title: string; lines: string[] }

const clock = (iso: string) => {
  const d = new Date(iso);
  return `${Number(bjDay(d).slice(5, 7))}月${Number(bjDay(d).slice(8, 10))}日 ${bjClock(d)}`;
};
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");

interface EvalRun { day: string; current: Record<"T1" | "T2", { threshold: number; posPass: number; pos: number; negPass: number; neg: number; mustPass: number; must: number }> }

export function evalSummary(): string {
  const st = readJson<{ lastReportDay?: string }>(paths.state("eval.json"), {});
  if (!st.lastReportDay) return "还没有评测";
  const file = paths.evalFile(`runs/${st.lastReportDay}.json`);
  if (!existsSync(file)) return `${st.lastReportDay}（明细缺失）`;
  const r = JSON.parse(readFileSync(file, "utf8")) as EvalRun;
  const g = (k: "T1" | "T2", name: string) => {
    const m = r.current[k];
    return m ? `${name}（门槛 ${m.threshold}）值得看的过门槛 ${pct(m.posPass, m.pos)}、误入 ${pct(m.negPass, m.neg)}` : "";
  };
  return `${r.day.slice(5)}：${[g("T1", "研究与试验"), g("T2", "媒体")].filter(Boolean).join("；")}`;
}

/** 信源一行：正常几个；连续失败的列名字与原因（active 的才算故障，probe 的只是注明）。 */
export function sourceSummary(today: string): string[] {
  const health = recentHealth(2, today);
  const sources = loadSources();
  const active = sources.filter((s) => s.status === "active");
  const failing = active.filter((s) => consecutiveFailures(health, s.id) >= 1);
  const lines = [`正常 ${active.length - failing.length}/${active.length} 个`];
  for (const s of failing) {
    const n = consecutiveFailures(health, s.id);
    const err = [...health].reverse().find((h) => h.sourceId === s.id && h.errors.length)?.errors[0] ?? "";
    lines.push(`❌ ${s.name} 连续 ${n} 次失败：${err.slice(0, 80)}`);
  }
  const probe = sources.filter((s) => s.status === "probe").map((s) => s.name);
  if (probe.length) lines.push(`未启用（被拒或未接入）：${probe.join("、")}`);
  return lines;
}

export function systemStatus(ed: Edition, opts: { draftNote: string; lastEmailAt?: string; now?: Date }): StatusBlock[] {
  const st = ed.stats ?? {};
  const scope = ed.scope;
  const range = scope
    ? `${scope.mode === "catch_up" ? "补追期" : "日常"}，${clock(scope.discoveryFrom)} – ${clock(scope.until)}`
    : `${clock(ed.window.start)} – ${clock(ed.window.end)}`;
  const blocks: StatusBlock[] = [];
  blocks.push({ title: "本期", lines: [
    `范围：${range}（北京时间）`,
    `采集 ${st.collected ?? 0} · 判断 ${st.judged ?? 0} · 预筛拦下 ${st.blocked ?? 0} · 过门槛 ${st.passed ?? 0} → 正文 ${st.body ?? 0}（含头条）· 快讯 ${st.flash ?? 0}`,
  ] });
  const alerts = ed.alerts ?? [];
  blocks.push({ title: "告警", lines: alerts.length ? alerts.map((a) => `${a.level === "error" ? "❌" : "⚠️"} ${a.message}`) : ["没有"] });
  blocks.push({ title: "信源", lines: sourceSummary(ed.day) });
  const y = todayUsage(addDays(ed.day, -1));
  const t = todayUsage(ed.day);
  blocks.push({ title: "模型用量", lines: [`昨天 ${y.calls} 次、约 ${y.costCny.toFixed(2)} 元；今天截至发信 ${t.calls} 次、约 ${t.costCny.toFixed(2)} 元`] });
  blocks.push({ title: "上次评测", lines: [evalSummary()] });
  blocks.push({ title: "公众号", lines: [opts.draftNote] });
  const open = openProposals();
  const pending = allProposals().filter((p) => p.status === "accepted");
  blocks.push({ title: "待你决定", lines: [
    open.length ? `${open.length} 项（见上方“待你决定”）` : "没有",
    ...(pending.length ? [`已同意、待落地：${pending.map((p) => `${p.id}「${p.title}」`).join("；")}`] : []),
  ] });
  const ib = inboxStatus();
  blocks.push({ title: "邮件回复", lines: [ib.lastError ? `⚠️ 读回复出错：${ib.lastError.slice(0, 120)}` : ib.lastCheckAt ? `上次查看 ${clock(ib.lastCheckAt)}` : "还没查过"] });
  const notes = notesSince(opts.lastEmailAt);
  if (notes.length) blocks.push({ title: "最近完成的开发", lines: notes.map((n) => `${n.wave}：${n.text}`) });
  return blocks;
}
