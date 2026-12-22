// 命令入口。日常由 launchd 每 30 分钟调用一次 `tick`；其余命令用于手动运行和排查。
//
//   npm run tick                      到点就出刊；平时每隔几小时采集 + 判断一轮
//   npm run collect [-- --only pubmed,ctgov]
//   npm run judge [-- --limit 20]
//   npm run compose [-- --day 2026-10-26 --no-model]
//   npm run daily [-- --day 2026-10-26]  采集 → 判断 → 编排，立即出一期（手动试跑用）
//   npm run status
//   npm run diagnose [-- <链接>]        “漏了”诊断：不带链接时处理所有未诊断的“漏了”反馈
//   npm run eval [-- --candidate prompts/candidates/x.md --tag x --propose]  在候选评分标准上重评并对比（W4b）
//   npm run eval [-- --import <Tech Radar 的 data/signals.json>]  评测：用人工判断过的样本检查打分并扫描门槛（W4）
//   npm run doctor [-- --net]          自检：环境、定时任务、信源、告警、数据完整性、git（--net 再检查代理端口）
//   npm run publish [-- --day 2026-10-26 --dry-run --force]   放进公众号草稿箱（--dry-run 只生成本地预览）
//   npm run email [-- --day 2026-10-26 --dry-run --force]     发到邮箱（--dry-run 只生成本地预览）
//   npm run inbox                     查一次收件箱，处理 ZL 对日报邮件的回复（W6；tick 随采集轮次自动查）
//   npm run proposals [-- list | accept P1 | reject P1 | applied P1 说明 | withdraw P1 说明]   待你决定的事项
//   npm run note -- <波次> <一两句>     开发记录（进下一封日报邮件）
//   npm run weekly [-- --day D]        每周编辑建议（W4c；每周一随日报邮件自动附上）
//   npm run efficiency [-- --day D]    检索效率报告（W5）
//   npm run models:compare [-- --preset kimi --limit 60]   打分模型对比（W5，D-005）
//   npm run brief [-- --day 2026-10-26]                        给 ZL 的微信简报（纯文本）
//   npm run feedback -- up 2 | down 5 --note 太水 | rescore 3 80 | missed <链接> | recent
import { isSpecialty, production, runSpecialty, schedule } from "./lib/specialty.ts";
import { specialtyStatus, specialtyTick } from "./ops/specialty.ts";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { runCollect } from "./collect/index.ts";
import { ensureWriting, readRawItems, runJudge, pendingItems, type JudgedIndex } from "./judge/index.ts";
import { todayUsage } from "./judge/llm.ts";
import { composeEdition, editionExists } from "./compose/index.ts";
import { loadSelection } from "./lib/config.ts";
import { readJson, writeJson } from "./lib/jsonl.ts";
import { log } from "./lib/log.ts";
import { paths } from "./lib/paths.ts";
import { bjAt, bjDay, weekday } from "./lib/time.ts";
import { loadPublishConfig, needsDraft, publishDraft, publishRow, previewFile, wechatDelivery } from "./publish/index.ts";
import { brief } from "./publish/brief.ts";
import { alertIfNoEdition, emailPreviewFile, emailRow, loadEmailConfig, needsEmail, sendEmail, smtpFromEnv } from "./publish/email.ts";
import { addNote } from "./ops/notes.ts";
import { checkInbox, inboxStatus } from "./feedback/email-reply.ts";
import { applyAccepted } from "./feedback/apply.ts";
import { allProposals, decide, markApplied, STATUS_TEXT, withdraw } from "./feedback/proposals.ts";
import { describeFeedback, recentFeedback, recordFeedback, type FeedbackInput } from "./feedback/cli.ts";
import { noteRun, recentRuns, recordRun, step } from "./ops/runs.ts";
import { loadOps } from "./ops/alerts.ts";
import { doctor } from "./ops/doctor.ts";
import { describeDiagnosis, diagnosePending, diagnoseUrl } from "./judge/missed.ts";
import { evalDue, runEval } from "./eval/run.ts";
import { importTechRadar } from "./eval/gold.ts";
import { proposeCandidate, runCandidate } from "./eval/candidate.ts";
import { compareModels } from "./eval/models.ts";
import { writeWeekly } from "./ops/weekly.ts";
import { writeEfficiency } from "./ops/efficiency.ts";
import { buildShortlist } from "./ops/shortlist.ts";

const args = process.argv.slice(2);
const cmd = args[0] ?? "help";
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

type TickState = { lastCollectAt?: string };

/** 评测每轮最多跑几分钟；当天模型调用用到预算的这个比例以上就不评测（把预算留给日报）。 */
const EVAL_MINUTES = 8;
const EVAL_MAX_BUDGET_SHARE = 0.5;

/** 出刊后在本地提交 data/ 和 daily-feed/；是否推送到 GitHub 由 config/ops.json 决定（目前不推送）。 */
function gitSync(day: string) {
  const { git: cfg } = loadOps();
  if (!cfg.commit) return;
  if (!existsSync(paths.root + "/.git")) return log.warn("[git] 不是 git 仓库，跳过备份");
  const git = (...a: string[]) => execFileSync("git", a, { cwd: paths.root, stdio: "pipe", encoding: "utf8" });
  try {
    git("add", "data", "daily-feed");
    if (git("status", "--porcelain", "data", "daily-feed").trim() === "") return;
    git("commit", "-m", `daily: ${day}`, "--", "data", "daily-feed");
    if (cfg.push) git("push", "origin", "HEAD");
    log.info(`[git] 已在本地提交${cfg.push ? "并推送到 GitHub" : "（不推送：config/ops.json）"}`);
  } catch (err) {
    log.warn(`[git] 备份失败（不影响日报本身）：${(err as Error).message.split("\n")[0]}`);
  }
}

/** 采集和判断各自出错都不中断后面的步骤：到出刊时间时，哪怕采集失败也要用已有的内容照常出刊。 */
async function collectAndJudge() {
  // 邮件回复（W6）：随采集轮次一起查，判断这一轮就能用上新的参考示例
  await step("inbox", () => checkInbox(), { onError: "continue", summarize: (r) => ({ processed: r.processed, ignored: r.ignored, error: r.error ?? "" }) });
  await step("collect", () => runCollect(), {
    onError: "continue",
    summarize: (r) => ({ new: r.items.length, failed: r.health.filter((h) => !h.ok && h.status === "active").map((h) => h.sourceId) }),
  });
  await step("judge", () => runJudge(), {
    onError: "continue",
    summarize: (r) => ({ judged: r.judged.length, passed: r.judged.filter((j) => j.passed).length, failures: r.failures, notJudged: r.pending, stoppedBy: r.stoppedBy ?? "" }),
  });
  writeJson(paths.state("tick.json"), { lastCollectAt: new Date().toISOString() } satisfies TickState);
}

/** “漏了”反馈的诊断：每轮 tick 都看一眼，没有新反馈时不花钱（W3）。 */
async function diagnoseFeedback() {
  await step("missed", () => diagnosePending(), { onError: "continue", summarize: (r) => ({ diagnosed: r.length }) });
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function withLock(fn: () => Promise<void>): Promise<void> {
  const lock = paths.cache("tick.lock");
  if (existsSync(lock)) {
    const [pid, at] = readFileSync(lock, "utf8").split(" ").map(Number);
    const age = Date.now() - (at ?? 0);
    if (pid && processAlive(pid) && age < loadOps().lockStaleHours * 3600_000) {
      log.info("[tick] 上一轮还在运行，跳过");
      noteRun("上一轮还在运行，跳过");
      return Promise.resolve();
    }
    log.warn(`[tick] 清除残留的锁（进程 ${pid} ${pid && processAlive(pid) ? "仍在但已超时" : "已不在"}）`);
  }
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, `${process.pid} ${Date.now()}`);
  return fn().finally(() => rmSync(lock, { force: true }));
}

async function tick() {
  const now = new Date();
  const day = bjDay(now);
  if (isSpecialty(day)) return specialtyTick(now, gitSync);
  const sel = loadSelection();
  const scheduled = sel.edition.weekdays.includes(weekday(day));
  const publishAt = bjAt(day, sel.edition.publishAt);
  if (scheduled && now >= publishAt && !editionExists(day)) {
    log.info(`[tick] 到出刊时间，开始第 ${day} 期`);
    await diagnoseFeedback();
    await collectAndJudge();
    await step("compose", () => composeEdition(day), {
      onError: "continue",
      summarize: (e) => ({ day, body: e.stats.body, flash: e.stats.flash, collected: e.stats.collected, alerts: e.alerts?.length ?? 0 }),
    });
    await draftIfEnabled(day);
    await emailIfEnabled(day);
    await alertIfLate(day);
    gitSync(day);
    return;
  }
  // 出刊后放草稿失败的（例如 IP 白名单、网络），之后每轮 tick 重试，直到当天次数上限
  if (scheduled && editionExists(day) && (needsDraft(day) || needsEmail(day))) {
    if (needsDraft(day)) await draftIfEnabled(day);
    await emailIfEnabled(day);
    gitSync(day);
  }
  await diagnoseFeedback();
  // ZL 在邮件里同意的事项：能自动落地的（换提示词等）在部署窗口外落地（W6）
  if (allProposals().some((p) => p.status === "accepted" && p.apply.kind === "replace_file")) {
    await step("apply", async () => applyAccepted(), { onError: "continue", summarize: (r) => ({ applied: r.map((p) => p.id).join(",") }) });
  }
  const state = readJson<TickState>(paths.state("tick.json"), {});
  // 出刊前 prePublishMinutes 分钟内每轮都采集判断（W2.1）：08:38 出刊那一轮只需收尾，08:45 的微信简报来得及
  const preWindow = (sel.edition.prePublishMinutes ?? 60) * 60_000;
  const prePublish = scheduled && !editionExists(day) && now < publishAt && now.getTime() >= publishAt.getTime() - preWindow;
  const every = prePublish ? 25 * 60_000 : (sel.edition.collectEveryHours ?? 2) * 3600_000;
  if (!state.lastCollectAt || now.getTime() - new Date(state.lastCollectAt).getTime() >= every) {
    await collectAndJudge();
  } else if (editionExists(day) && evalDue(day) && todayUsage(day).calls < sel.budget.maxLlmCallsPerDay * EVAL_MAX_BUDGET_SHARE) {
    // 评测（W4）：只在当天这期出完、这一轮不采集时跑；每轮最多 EVAL_MINUTES 分钟，没评完下一轮接着评（有缓存，不重复花钱）
    await step("eval", () => runEval({ deadlineMs: Date.now() + EVAL_MINUTES * 60_000 }), {
      onError: "continue",
      summarize: (r) => ({ cases: r.cases, scored: r.scored, complete: r.complete, stoppedBy: r.stoppedBy ?? "" }),
    });
  } else {
    const minutes = Math.round((now.getTime() - new Date(state.lastCollectAt).getTime()) / 60_000);
    noteRun(`无事可做：${editionExists(day) ? "今天这期已出" : "未到出刊时间"}，距上次采集 ${minutes} 分钟`);
  }
}

async function draftIfEnabled(day: string) {
  if (!loadPublishConfig().wechat.enabled) return;
  try {
    await publishDraft(day);
  } catch (err) {
    log.error(`[publish] ${(err as Error).message}`);   // 发布失败不影响日报本身和备份
  }
}

/** 出刊时间过了一阵还没出刊（编排出错、整轮失败）：发一封告警邮件，每天一次（W3.2）。 */
async function alertIfLate(day: string) {
  if (editionExists(day)) return;
  const failed = recentRuns(1).flatMap((r) => r.steps.filter((s) => !s.ok).map((s) => `${s.name}：${s.error ?? ""}`)).at(-1);
  try {
    await alertIfNoEdition(day, failed ? `最近一次出错的步骤是 ${failed.slice(0, 200)}` : "没有记录到出错的步骤（可能是采集或判断太慢）");
  } catch (err) {
    log.error(`[email] 告警邮件发送失败：${(err as Error).message}`);
  }
}

async function emailIfEnabled(day: string) {
  if (!needsEmail(day)) return;
  try {
    await sendEmail(day);
  } catch (err) {
    log.error(`[email] ${(err as Error).message}`);   // 邮件失败不影响日报本身和备份
  }
}

function status() {
  const day = opt("day") ?? bjDay();
  if (isSpecialty(day)) return console.log(specialtyStatus(day));
  const from = production().specialtyFrom;
  if (from) console.log(`专科②自 ${from} 启用，首期 ${schedule(from).name}`);
  const index = readJson<JudgedIndex>(paths.state("judged.json"), {});
  const usage = todayUsage(day);
  const tickState = readJson<TickState>(paths.state("tick.json"), {});
  console.log(`北京时间今天：${day}`);
  console.log(`今天这期：${editionExists(day) ? "已出" : "未出"}`);
  console.log(`上次采集：${tickState.lastCollectAt ?? "从未"}`);
  console.log(`待判断：${pendingItems(day, index).length} 条`);
  console.log(`今天模型调用：${usage.calls} 次，约 ${usage.costCny.toFixed(2)} 元（估算）`);
  const row = publishRow(day);
  const publishConfig = loadPublishConfig();
  const on = publishConfig.wechat.enabled;
  const delivery = wechatDelivery(publishConfig);
  console.log(`推送规则：周一至周五 ${delivery.sendAt}（${delivery.timezone}），订阅号助手人工确认；日期在 config/selection.json，时间在 config/publish.json`);
  console.log(`公众号草稿：${!on ? "未开启" : !row ? "未放" : row.status === "drafted" ? `已放（${row.title}）` : `${row.status}，已试 ${row.attempts} 次：${(row.lastError ?? "").split("\n")[0]}`}`);
  const inbox = inboxStatus();
  console.log(`收件箱：${inbox.lastCheckAt ? `上次查看 ${inbox.lastCheckAt}` : "还没查过"}${inbox.lastError ? `；最近出错：${inbox.lastError}` : ""}`);
  const mail = emailRow(day);
  const missing = smtpFromEnv().missing;
  console.log(`邮件：${!loadEmailConfig().enabled ? "未开启" : missing.length ? `未配置（.env 缺 ${missing.join("、")}）` : !mail ? "未发" : mail.status === "sent" ? `已发（${mail.sentAt}）` : `${mail.status}，已试 ${mail.attempts} 次：${(mail.lastError ?? "").split("\n")[0]}`}`);
}

async function main() {
  switch (cmd) {
    case "collect":
      await recordRun(cmd, () => runCollect({ only: opt("only")?.split(",") }));
      break;
    case "judge":
      await recordRun(cmd, () => runJudge({ limit: opt("limit") ? Number(opt("limit")) : undefined }));
      break;
    case "compose": {
      const day = opt("day") ?? bjDay();
      if (isSpecialty(day)) {
        if (flag("only")) throw new Error("专科日报不能绕过核验指定条目");
        if (day > bjDay() || new Date() < bjAt(day, schedule(day).cutoff)) throw new Error("专科尚未截稿");
        if (publishRow(day)?.status === "drafted") throw new Error("已有草稿，禁止覆盖交接版本");
        await recordRun(cmd, () => withLock(() => runSpecialty(day, "compose")));
        console.log(specialtyStatus(day));
        break;
      }
      // --only：ZL 指定条目出刊（W10）。低于写稿门槛的条目先补中文文案，再绕过范围/门槛/归并直接排版。
      const only = opt("only")?.split(",").map((s) => s.trim()).filter(Boolean);
      if (only?.length) {
        const items = readRawItems(day, 5).filter((i) => only.includes(i.id));
        const missing = only.filter((id) => !items.some((i) => i.id === id));
        if (missing.length) throw new Error(`找不到这些条目（最近 5 天内采集的才可以）：${missing.join("、")}`);
        const { written, failed } = await recordRun("pick", () => ensureWriting(items));
        console.log(`指定条目 ${items.length} 条，补文案成功 ${written.length} 条${failed.length ? `，失败：${failed.map((f) => `${f.id}（${f.error}）`).join("；")}` : ""}`);
        if (failed.length) throw new Error("有条目没补上文案，未出刊");
      }
      await recordRun(cmd, () => composeEdition(day, { only, useModel: !flag("no-model") }));
      console.log(`已生成：${paths.dailyFeed(day, "md")}\n内部版：${paths.dailyInternal(day)}`);
      break;
    }
    case "daily": {
      const day = opt("day") ?? bjDay();
      if (isSpecialty(day)) {
        const { topic, cutoff } = schedule(day);
        if (day > bjDay()) throw new Error("不能提前出未来期");
        const mode = !topic ? "weekend" : new Date() < bjAt(day, cutoff) ? "prepare" : "daily";
        if (publishRow(day)?.status === "drafted") throw new Error("已有草稿，禁止覆盖交接版本");
        await recordRun(cmd, () => withLock(() => runSpecialty(day, mode)));
        console.log(specialtyStatus(day));
        break;
      }
      await recordRun(cmd, () => withLock(async () => {
        await collectAndJudge();
        await step("compose", () => composeEdition(day));
      }));
      console.log(`已生成：${paths.dailyFeed(day, "md")}\n内部版：${paths.dailyInternal(day)}`);
      break;
    }
    case "tick":
      await recordRun(cmd, () => withLock(tick));
      break;
    case "diagnose": {
      const url = args[1] && !args[1].startsWith("--") ? args[1] : undefined;
      if (url) console.log(describeDiagnosis(await diagnoseUrl(url, `adhoc-${Date.now()}`)));
      else {
        const done = await recordRun(cmd, () => diagnosePending());
        console.log(done.length ? done.map(describeDiagnosis).join("\n\n") : "没有待诊断的“漏了”反馈。");
      }
      break;
    }
    case "eval": {
      const file = opt("import");
      if (file) {
        const cases = importTechRadar(file);
        const n = (l: string) => cases.filter((c) => c.label === l).length;
        console.log(`已导入 Tech Radar 评测样本 ${cases.length} 条：应该见报 ${n("must")}、值得看 ${n("good")}、不该见报 ${n("no")}、范围差异 ${n("scope_diff")}`);
        break;
      }
      const cand = opt("candidate");
      if (cand) {
        // W4b：在候选评分标准上重评并与正式标准对比；--propose 时登记为“待你决定”
        const { report, result } = await recordRun(cmd, () => runCandidate({ file: cand, tag: opt("tag") ?? "candidate", dailyDays: opt("daily-days") ? Number(opt("daily-days")) : 3, force: flag("force") }));
        console.log(`候选评测完成：样本 ${result.candidate.length} 条、日常 ${result.daily.length} 条${result.stoppedBy ? `（没评完：${result.stoppedBy}）` : ""}\n报告：${report}`);
        if (flag("propose") && !result.stoppedBy) { const p = proposeCandidate(result); console.log(`已登记为待你决定：${p.id} ${p.title}`); }
        break;
      }
      const r = await recordRun(cmd, () => runEval());
      console.log(r.complete ? (r.report ? `评测完成（${r.scored} 条）：${r.report}` : "没有评测样本") : `未评完（${r.scored}/${r.cases}）：${r.stoppedBy}`);
      break;
    }
    case "doctor":
      process.exitCode = await doctor({ net: flag("net") });
      break;
    case "status":
      status();
      break;
    case "publish": {
      const day = opt("day") ?? bjDay();
      const row = await publishDraft(day, { dryRun: flag("dry-run"), force: flag("force") });
      console.log(`预览：${previewFile(day)}`);
      if (!flag("dry-run")) console.log(row.status === "drafted" ? `已放进草稿箱：${row.title}` : `未放进草稿箱（${row.status}）：${row.lastError ?? ""}`);
      if (row.status === "failed") process.exitCode = 1;
      break;
    }
    case "email": {
      const day = opt("day") ?? bjDay();
      const row = await sendEmail(day, { dryRun: flag("dry-run"), force: flag("force") });
      console.log(`预览：${emailPreviewFile(day)}`);
      if (!flag("dry-run")) console.log(row.status === "sent" ? `已发到邮箱：${row.subject}` : `未发送（${row.status}）：${row.lastError ?? ""}`);
      if (row.status === "failed") process.exitCode = 1;
      break;
    }
    case "weekly": {
      const { file, blocks } = writeWeekly(opt("day") ?? bjDay());
      console.log(blocks.map((b) => `${b.title}：\n${b.lines.map((l) => `  · ${l}`).join("\n")}`).join("\n"));
      console.log(`\n全文：${file}`);
      break;
    }
    case "efficiency": {
      const { file } = writeEfficiency(opt("day") ?? bjDay());
      console.log(`检索效率报告：${file}`);
      break;
    }
    case "models:compare": {
      const { report, result } = await recordRun(cmd, () => compareModels({ preset: opt("preset") ?? "kimi", limit: opt("limit") ? Number(opt("limit")) : undefined, force: flag("force") }));
      console.log(result.skipped ? `跳过：${result.skipped}` : `对比完成：${result.results?.length ?? 0} 条${result.stoppedBy ? `（没评完：${result.stoppedBy}）` : ""}`);
      console.log(`报告：${report}`);
      break;
    }
    case "inbox": {
      const r = await recordRun(cmd, () => checkInbox());
      console.log(`收件箱：处理 ${r.processed} 封，忽略 ${r.ignored} 封${r.error ? `；出错：${r.error}` : ""}`);
      break;
    }
    case "proposals": {
      const [sub, id] = [args[1] ?? "list", args[2]];
      const note = args.slice(3).join(" ");
      if (sub === "list") for (const p of allProposals()) console.log(`${p.id} [${STATUS_TEXT[p.status]}] ${p.title}${p.appliedNote ? `（${p.appliedNote}）` : ""}`);
      else if (sub === "applied" && id) console.log(`已标记落地：${markApplied(id, note || "已落地").id}`);
      else if (sub === "withdraw" && id) console.log(`已撤回：${withdraw(id, note || "撤回").id}`);
      else if ((sub === "accept" || sub === "reject") && id) console.log(decide(id, sub, { origin: "cli", note }));
      else throw new Error("用法：proposals list | accept|reject <P1> [说明] | applied <P1> <说明> | withdraw <P1> <说明>");
      break;
    }
    case "note": {
      const r = addNote(args[1] ?? "", args.slice(2).join(" "));
      console.log(`已记下：${r.wave} ${r.text}`);
      break;
    }
    case "brief":
      console.log(brief(opt("day") ?? bjDay()));
      break;
    case "shortlist":
      console.log(buildShortlist(opt("day") ?? bjDay(), opt("n") ? Number(opt("n")) : 12));
      break;
    case "feedback": {
      const action = args[1];
      if (action === "recent") { console.log(recentFeedback()); break; }
      if (!["up", "down", "rescore", "missed"].includes(action ?? "")) throw new Error("用法：feedback up|down <编号> / rescore <编号> <分数> / missed <链接> [--note 说明] [--day YYYY-MM-DD] / recent");
      const input: FeedbackInput = {
        action: action as FeedbackInput["action"], day: opt("day") ?? bjDay(), note: opt("note"),
        origin: opt("origin") === "wechat" ? "wechat" : "cli",
      };
      if (action === "missed") input.url = args[2];
      else input.n = Number(args[2]);
      if (action === "rescore") input.score = Number(args[3]);
      console.log(describeFeedback(recordFeedback(input)));
      break;
    }
    default:
      console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).join("\n"));
  }
}

main().catch((err) => {
  log.error(`[${cmd}] ${(err as Error).stack ?? err}`);
  process.exitCode = 1;
});
