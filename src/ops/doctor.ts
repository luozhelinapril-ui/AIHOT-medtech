// npm run doctor：一次性检查整个系统是否健康。默认不联网；--net 时再检查代理端口能否连上。
// 有 ❌ 时退出码为 1（可以给看门狗或 Hermes 用）。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { connect } from "node:net";
import { execFileSync } from "node:child_process";
import { isSpecialty, production, schedule } from "../lib/specialty.ts";
import { loadPublishConfig, publishRow, wechatDelivery } from "../publish/index.ts";
import { specialtyStatus } from "./specialty.ts";
import { loadSources } from "../lib/config.ts";
import { readJson, readJsonl } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";
import { bjClock, bjDay } from "../lib/time.ts";
import type { Item, Judgment } from "../lib/types.ts";
import { emailHealth } from "../publish/email.ts";
import { inboxStatus } from "../feedback/email-reply.ts";
import { listEditions, editionScope } from "../compose/scope.ts";
import { computeAlerts, consecutiveFailures, loadOps, recentHealth } from "./alerts.ts";
import { recentRuns } from "./runs.ts";

type Level = "ok" | "warn" | "error";
interface Check { level: Level; title: string; detail?: string }
const icon: Record<Level, string> = { ok: "✅", warn: "⚠️ ", error: "❌" };

const bj = (iso: string) => `${bjDay(new Date(iso)).slice(5)} ${bjClock(new Date(iso))}`;
const ago = (iso: string) => {
  const m = (Date.now() - new Date(iso).getTime()) / 60_000;
  return m < 90 ? `${Math.round(m)} 分钟前` : `${Math.round(m / 6) / 10} 小时前`;
};

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

function dirSize(dir: string): number {
  return walk(dir).reduce((a, f) => a + statSync(f).size, 0);
}
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** 数据完整性：JSONL 每一行能解析、必填字段齐全、判断结果对得上原始条目、状态文件能读。 */
export function checkIntegrity(): Check[] {
  const checks: Check[] = [];
  const badLines: string[] = [];
  for (const f of walk(join(paths.root, "data")).filter((f) => f.endsWith(".jsonl"))) {
    const lines = readFileSync(f, "utf8").split("\n").filter((l) => l.trim());
    const bad = lines.filter((l) => { try { JSON.parse(l); return false; } catch { return true; } }).length;
    if (bad) badLines.push(`${f.replace(paths.root, "")}：${bad} 行`);
  }
  checks.push(badLines.length
    ? { level: "warn", title: "有无法解析的行（多半是写到一半被中断，读取时会跳过）", detail: badLines.join("；") }
    : { level: "ok", title: "所有 JSONL 文件都能解析" });

  const raw = walk(join(paths.root, "data", "raw")).filter((f) => f.endsWith(".jsonl")).flatMap((f) => readJsonl<Item>(f));
  const ids = new Set<string>();
  let dup = 0, missing = 0;
  for (const r of raw) {
    if (ids.has(r.id)) dup++;
    ids.add(r.id);
    if (!r.id || !r.sourceId || !r.url || !r.title || !r.collectedAt) missing++;
  }
  checks.push(dup || missing
    ? { level: "warn", title: `原始条目 ${raw.length} 条，其中重复 ID ${dup} 条、缺必填字段 ${missing} 条` }
    : { level: "ok", title: `原始条目 ${raw.length} 条，ID 唯一、必填字段齐全` });

  const judged = walk(join(paths.root, "data", "judged")).filter((f) => f.endsWith(".jsonl")).flatMap((f) => readJsonl<Judgment>(f));
  const orphans = judged.filter((j) => !ids.has(j.itemId)).length;
  const index = readJson<Record<string, unknown>>(paths.state("judged.json"), {});
  const judgedIds = new Set(judged.map((j) => j.itemId));
  const indexMissing = [...judgedIds].filter((id) => !(id in index)).length;
  checks.push(orphans || indexMissing
    ? { level: "warn", title: `判断结果 ${judged.length} 条：${orphans} 条找不到原始条目，${indexMissing} 条不在已判断索引里（会被重复判断，但有缓存不重复付费）` }
    : { level: "ok", title: `判断结果 ${judged.length} 条，都对得上原始条目和已判断索引` });

  const stateFiles = existsSync(join(paths.root, "data", "state")) ? readdirSync(join(paths.root, "data", "state")).filter((f) => f.endsWith(".json")) : [];
  const brokenState = stateFiles.filter((f) => { try { JSON.parse(readFileSync(paths.state(f), "utf8")); return false; } catch { return true; } });
  checks.push(brokenState.length
    ? { level: "error", title: `状态文件损坏：${brokenState.join("、")}`, detail: "可以用 git 恢复上一次提交的版本：git checkout -- data/state/<文件>" }
    : { level: "ok", title: `状态文件 ${stateFiles.length} 个都能读` });
  return checks;
}

function tcpReachable(host: string, port: number, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export async function doctor(opts: { net?: boolean } = {}): Promise<number> {
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);
  const ops = loadOps();

  // 环境
  const major = Number(process.versions.node.split(".")[0]);
  add(major >= 24 ? { level: "ok", title: `Node ${process.version}` } : { level: "warn", title: `Node ${process.version}（需要 24 以上；在 Mac Mini 上运行时应为 24）` });
  const today = bjDay();
  const specialty = isSpecialty(today);
  if (!specialty) {
    add(emailHealth(today));
    const ib = inboxStatus();
    add(ib.lastError ? { level: "warn", title: "读邮件回复失败（反馈收不到）", detail: ib.lastError.slice(0, 200) }
      : { level: "ok", title: `邮件回复：${ib.lastCheckAt ? `上次查看 ${bjClock(new Date(ib.lastCheckAt))}（北京时间）` : "还没查过（随下一轮采集查看）"}` });
  }
  add(process.env.DEEPSEEK_API_KEY ? { level: "ok", title: "DeepSeek 密钥已配置" } : { level: "error", title: "没有 DEEPSEEK_API_KEY：判断会整轮停止", detail: "在 .env 里填写" });
  const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
  // 只显示主机和端口：代理地址里可能带账号密码
  const shown = (u: URL) => `${u.hostname.length > 40 ? `${u.hostname.slice(0, 40)}…` : u.hostname}:${u.port || 80}`;
  if (!proxy) add({ level: "warn", title: "未设置 HTTPS_PROXY，请留意海外信源连接情况" });
  else if (opts.net) {
    const u = new URL(proxy);
    const ok = await tcpReachable(u.hostname, Number(u.port || 80));
    add(ok ? { level: "ok", title: `代理 ${shown(u)} 可以连上` } : { level: "error", title: `代理 ${shown(u)} 连不上：代理工具可能没开` });
  } else add({ level: "ok", title: `代理已配置（${shown(new URL(proxy))}）；加 --net 检查能否连上` });

  // 定时任务
  const runs = recentRuns(7);
  const last = runs.at(-1);
  if (!last) add({ level: "warn", title: "还没有运行记录", detail: "定时任务装了吗？zsh ops/install-launchd.sh（W2 之前的运行没有记录）" });
  else {
    const minutes = (Date.now() - new Date(last.startedAt).getTime()) / 60_000;
    add({
      level: minutes <= ops.alerts.schedulerStaleMinutes ? "ok" : "warn",
      title: `上一次运行：${last.cmd}，${ago(last.startedAt)}（北京时间 ${bj(last.startedAt)}），${last.ok ? "成功" : "有错误"}`,
      detail: last.note ?? last.error,
    });
    const ticks24 = runs.filter((r) => r.cmd === "tick" && Date.now() - new Date(r.startedAt).getTime() <= 24 * 3600_000).length;
    add({ level: "ok", title: `过去 24 小时 tick ${ticks24} 次（正常约 48 次）` });
  }

  const { specialtyFrom: from, threePartFrom } = production();
  if (from) {
    const cfg = loadPublishConfig();
    const when = schedule(specialty ? today : from);
    const ready = cfg.wechat.enabled && existsSync(join(paths.root, cfg.wechat.cover));
    add({ level: ready ? "ok" : "error", title: `专科自 ${from} 接管，${threePartFrom ? threePartFrom + " 起三段式，" : ""}${when.cutoff} 截稿，公众号草稿${ready ? "已启用" : "未启用或缺封面"}` });
    try {
      execFileSync(process.execPath, ["src/run.ts", "validate", ...(threePartFrom ? ["--three-part"] : [])], {cwd: join(paths.root, "specialty"), stdio: "pipe"});
      add({ level: "ok", title: "专科 CLI 与配置校验通过" });
    } catch { add({ level: "error", title: "专科配置或依赖异常，请检查 npm run specialty -- validate" }); }
  }
  if (specialty) {
    const row = publishRow(today);
    const overdue = schedule(today).topic && bjClock() >= wechatDelivery().sendAt && row?.status !== "drafted";
    const latest = runs.filter(r => r.cmd === "tick" && bjDay(new Date(r.startedAt)) === today && r.steps.length).at(-1);
    const state = specialtyStatus(today);
    const sources = readJson<{sources: {sourceId: string; status: string}[]} | null>(
      join(paths.root, "specialty/data/health", today, "latest.json"), null);
    const failures = sources?.sources.filter(s => ["blocked", "error"].includes(s.status)) ?? [];
    if (failures.length) add({ level: "warn", title: "专科采集失败或受阻：" + failures.map(s => s.sourceId).join("、") });
    add({ level: overdue || row?.status === "failed" || latest?.ok === false ? "error" : "ok", title: state, detail: latest?.error });
  } else {
    // 出刊
    const eds = listEditions();
    const latest = eds.at(-1);
    add(latest ? { level: "ok", title: `最近一期：${latest.day}（出刊于北京时间 ${bj(latest.generatedAt)}），共 ${eds.length} 期` } : { level: "warn", title: "还没有出过刊" });
    const scope = editionScope(new Date());
    add({ level: "ok", title: `general 范围：${scope.mode === "daily" ? "日常" : "补追期"}，收录 ${bj(scope.discoveryFrom)} 之后新采集的条目` });

    // 信源
    const health = recentHealth(2);
    for (const s of loadSources().filter((x) => x.status !== "paused")) {
      const rows = health.filter((h) => h.sourceId === s.id);
      const lastRow = rows.at(-1);
      if (!lastRow) { add({ level: s.status === "probe" ? "ok" : "warn", title: `信源 ${s.name}：两天内没有采集记录` }); continue; }
      const fails = consecutiveFailures(health, s.id);
      const added = rows.reduce((a, r) => a + r.new, 0);
      const level: Level = s.status === "probe" ? "ok" : fails >= ops.alerts.sourceFailRuns ? "error" : fails > 0 ? "warn" : "ok";
      add({ level, title: `信源 ${s.name}（${s.status}）：${fails ? `连续失败 ${fails} 次` : "正常"}，两天新增 ${added} 条`, detail: fails ? lastRow.errors[0]?.slice(0, 140) : undefined });
    }

    // 告警
    const alerts = computeAlerts();
    if (alerts.length === 0) add({ level: "ok", title: "没有告警" });
    for (const a of alerts) add({ level: a.level, title: `告警：${a.message}` });

  }
  for (const c of checkIntegrity()) add(c);

  // git 与磁盘
  if (existsSync(join(paths.root, ".git"))) {
    try {
      const git = (...a: string[]) => execFileSync("git", a, { cwd: paths.root, encoding: "utf8", stdio: "pipe" }).trim();
      const dirty = git("status", "--porcelain").split("\n").filter(Boolean).length;
      add({ level: "ok", title: `git：最近提交 ${git("log", "-1", "--format=%h %s").slice(0, 60)}；未提交的改动 ${dirty} 个；出刊后${ops.git.commit ? "自动提交" : "不提交"}、${ops.git.push ? "推送" : "不推送"}` });
    } catch (err) {
      add({ level: "warn", title: `git 状态读不到：${(err as Error).message.split("\n")[0]}` });
    }
  } else add({ level: "warn", title: "不是 git 仓库：数据没有备份" });
  add({ level: "ok", title: `磁盘：data/ ${mb(dirSize(join(paths.root, "data")))}，模型调用缓存 ${mb(dirSize(paths.cache("llm")))}` });

  for (const c of checks) console.log(`${icon[c.level]} ${c.title}${c.detail ? `\n     ${c.detail}` : ""}`);
  const errors = checks.filter((c) => c.level === "error").length;
  const warns = checks.filter((c) => c.level === "warn").length;
  console.log(`\n${errors ? "❌" : warns ? "⚠️ " : "✅"} 共 ${checks.length} 项：错误 ${errors}，提醒 ${warns}`);
  return errors ? 1 : 0;
}
