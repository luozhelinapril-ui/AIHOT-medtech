// 故障注入验收：锁、JSONL 尾损坏、HTTP 200 空解析、模型 key/预算/unknown、原子出版、日期边界。
import path from "node:path";
import { readFile, rm, writeFile } from "node:fs/promises";
import { loadConfig } from "../lib/config.ts";
import { acquireLock, writeTestLock } from "../lib/lock.ts";
import { readJsonlTree, sha256, writeJsonAtomic, writeTextAtomic, ensureDir } from "../lib/fsx.ts";
import { ModelClient, ModelError } from "../judge/model.ts";
import { collectRss } from "../collect/rss.ts";
import { healthOf, type CollectContext } from "../collect/common.ts";
import { buildEditions, publishLive, type BuildResult } from "../compose/index.ts";
import { applySuggestionToWatchlist, evaluateTermRows } from "../terms/index.ts";
import { beijingDate, issueWindow } from "../lib/time.ts";
import type { Edition, SourceConfig } from "../lib/types.ts";

export interface FaultCase {
  id: string;
  name: string;
  expected: string;
  actual: string;
  passed: boolean;
  evidence: string;
}

const FIXTURES = path.join("data", "state", "fault-fixtures");

export async function runFaults(): Promise<{ cases: FaultCase[]; output: string; passed: number; failed: number }> {
  const cases: FaultCase[] = [];
  const stamp = `${beijingDate()}-${Date.now()}`;
  const dir = path.join(FIXTURES, stamp);
  await ensureDir(dir);
  const config = await loadConfig();

  // 1. 并发锁：活着的持有者必须阻止第二次启动；死进程的锁可以按记录清理。
  try {
    const lockDir = path.join(dir, "locks");
    await writeTestLock(lockDir, "collect", { name: "collect", pid: process.pid, host: (await import("node:os")).hostname(), startedAt: new Date().toISOString(), command: "fault-test" });
    let blocked = false;
    try {
      await acquireLock(lockDir, "collect", "second-run");
    } catch {
      blocked = true;
    }
    let takeover = false;
    const deadLock = path.join(dir, "locks-dead");
    await writeTestLock(deadLock, "collect", { name: "collect", pid: 999_999, host: (await import("node:os")).hostname(), startedAt: new Date().toISOString(), command: "dead" });
    try {
      const lock = await acquireLock(deadLock, "collect", "takeover");
      takeover = true;
      await lock.release();
    } catch {
      takeover = false;
    }
    cases.push({ id: "lock", name: "同期重复启动", expected: "活锁阻止第二次启动；死进程锁可接管", actual: `blocked=${blocked}; takeover=${takeover}`, passed: blocked && takeover, evidence: lockDir });
  } catch (error) {
    cases.push({ id: "lock", name: "同期重复启动", expected: "锁语义正确", actual: String(error), passed: false, evidence: dir });
  }

  // 2. JSONL 尾部损坏：保留原字节，返回坏行，不静默截断。
  try {
    const file = path.join(dir, "corrupt", "day.jsonl");
    const valid = JSON.stringify({ id: "ok-1", title: "valid" });
    await ensureDir(path.dirname(file));
    await writeFile(file, `${valid}\n{"id":"broken",`);
    const before = sha256(await readFile(file));
    const parsed = await readJsonlTree(file);
    const after = sha256(await readFile(file));
    cases.push({ id: "jsonl-tail", name: "归档尾部损坏", expected: "保留原始字节，坏行显式返回", actual: `records=${parsed.records.length}; badLines=${parsed.badLines.length}; bytesUnchanged=${before === after}`, passed: parsed.records.length === 1 && parsed.badLines.length === 1 && before === after, evidence: file });
  } catch (error) {
    cases.push({ id: "jsonl-tail", name: "归档尾部损坏", expected: "保留原始字节", actual: String(error), passed: false, evidence: dir });
  }

  // 3. HTTP 200 但解析为空：必须报 error，不能当正常无更新。
  try {
    const source: SourceConfig = { id: "fault-rss", name: "Fault RSS", kind: "rss", status: "active", tier: "T2", sourceType: "industry_media", lang: "en", specialties: ["*"], config: { feedUrls: ["https://fault.invalid/feed"] } };
    const ctx: CollectContext = { runId: "faults", collectionDate: beijingDate(), from: "", to: "", mode: "daily", calendar: config.calendar, sources: config.sources, snapshotRoot: path.join(dir, "snapshots"), now: new Date(), fetchImpl: (async () => new Response("<rss><channel><title>empty</title></channel></rss>", { status: 200 })) as typeof fetch };
    const result = await collectRss(source, ctx, healthOf("faults", source, Date.now()));
    cases.push({ id: "http-200-empty", name: "HTTP 200 但解析为空", expected: "health.status=error 且 parsed=0", actual: `status=${result.health.status}; parsed=${result.health.parsed}; error=${result.health.error}`, passed: result.health.status === "error" && result.health.parsed === 0, evidence: path.join(dir, "snapshots") });
  } catch (error) {
    cases.push({ id: "http-200-empty", name: "HTTP 200 但解析为空", expected: "明确报错", actual: String(error), passed: false, evidence: dir });
  }

  // 4. 模型 key 缺失：离线且无缓存时必须标 KEY_MISSING，不能伪造结果。
  try {
    const client = new ModelClient({ models: config.models, cacheDir: path.join(dir, "cache-empty"), budgetDir: path.join(dir, "budget"), offline: true });
    let code = "";
    try {
      await client.callJson("write", "prompt", "input", (value): value is never => Boolean(value));
    } catch (error) {
      if (error instanceof ModelError) code = error.code;
    }
    cases.push({ id: "model-key", name: "模型 key 缺失", expected: "KEY_MISSING，保持待处理", actual: `code=${code}`, passed: code === "KEY_MISSING", evidence: dir });
  } catch (error) {
    cases.push({ id: "model-key", name: "模型 key 缺失", expected: "KEY_MISSING", actual: String(error), passed: false, evidence: dir });
  }

  // 5. 预算耗尽：即使 key 存在也必须停止，不能继续付费。
  try {
    const previous = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-key-not-used";
    const client = new ModelClient({ models: config.models, cacheDir: path.join(dir, "cache-budget"), budgetDir: path.join(dir, "budget-budget"), maxCallsPerDay: 0, fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch });
    let code = "";
    try {
      await client.callJson("write", "prompt", "input", (value): value is never => Boolean(value));
    } catch (error) {
      if (error instanceof ModelError) code = error.code;
    }
    if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previous;
    cases.push({ id: "model-budget", name: "预算耗尽", expected: "BUDGET_EXCEEDED，保留积压", actual: `code=${code}`, passed: code === "BUDGET_EXCEEDED", evidence: path.join(dir, "budget-budget") });
  } catch (error) {
    cases.push({ id: "model-budget", name: "预算耗尽", expected: "BUDGET_EXCEEDED", actual: String(error), passed: false, evidence: dir });
  }

  // 6. 响应丢失：存在意图文件但无结果时必须标 UNKNOWN_CHARGE，不盲目重试。
  try {
    const previous = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-key-not-used";
    const cacheDir = path.join(dir, "cache-unknown");
    await ensureDir(cacheDir);
    const prompt = "prompt";
    const input = "input";
    let attempts = 0;
    const client = new ModelClient({ models: config.models, cacheDir, budgetDir: path.join(dir, "budget-unknown"),
      fetchImpl: async () => { attempts++; throw new Error("模拟响应丢失"); } });
    let code = "";
    try {
      await client.callJson("write", prompt, input, (value): value is never => Boolean(value));
    } catch (error) {
      if (error instanceof ModelError) code = error.code;
    }
    if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previous;
    let retry = "";
    try {
      await client.callJson("write", prompt, input, (value): value is never => Boolean(value));
    } catch (error) {
      if (error instanceof ModelError) retry = error.code;
    }
    cases.push({ id: "model-unknown", name: "模型响应丢失", expected: "UNKNOWN_CHARGE，不自动重试",
      actual: `code=${code}, retry=${retry}, attempts=${attempts}`,
      passed: code === "UNKNOWN_CHARGE" && retry === code && attempts === 1, evidence: cacheDir });
  } catch (error) {
    cases.push({ id: "model-unknown", name: "模型响应丢失", expected: "UNKNOWN_CHARGE", actual: String(error), passed: false, evidence: dir });
  }

  // 7. 原子出版：中断时不能暴露半份成稿；重跑只提交一次。
  try {
    const root = path.join(dir, "publish");
    const issueDate = "2099-01-01";
    const edition: Edition = {
      issueId: `${issueDate}__ortho_spine`,
      issueDate,
      topicId: "ortho_spine",
      topicName: "骨科与脊柱",
      windowStart: new Date().toISOString(),
      windowEnd: new Date().toISOString(),
      replay: false,
      runMode: "live",
      contentStatus: "insufficient",
      healthStatus: "degraded",
      itemIds: [],
      items: [],
      sections: config.selection.report.sections.map((section) => ({ id: section, name: config.taxonomy.sections[section]?.name ?? section, itemIds: [] })),
      flash: [],
      lede: { text: "fault fixture", source: "template" },
      configHash: "fault",
      taxonomyHash: "fault",
      watchlistHash: "fault",
      inputHash: "fault",
      judgmentVersion: "fault",
      modelIds: [],
      generatedAt: new Date().toISOString(),
      notes: [],
      blockedReasons: []
    };
    const result: BuildResult = { editions: [edition], events: [], publishRecords: [], candidates: [], health: [], runId: "faultrun", inputHash: "fault" };
    process.env.AIHOT_FAULT = "publish-crash";
    let crashed = false;
    try {
      await publishLive(result, config, root);
    } catch {
      crashed = true;
    }
    delete process.env.AIHOT_FAULT;
    const finalDir = path.join(root, issueDate.slice(0, 4), edition.issueId);
    const halfExposed = await (await import("node:fs/promises")).stat(path.join(finalDir, "complete.json")).then(() => true).catch(() => false);
    const stageExists = await (await import("node:fs/promises")).stat(path.join(root, ".staging", `${edition.issueId}-faultrun`, "complete.json")).then(() => true).catch(() => false);
    await publishLive(result, config, root);
    const committed = await (await import("node:fs/promises")).stat(path.join(finalDir, "complete.json")).then(() => true).catch(() => false);
    cases.push({ id: "atomic-publish", name: "多文件出版中断", expected: "中断不暴露成稿；重跑提交一次", actual: `crashed=${crashed}; halfExposed=${halfExposed}; stageExists=${stageExists}; committedAfterRetry=${committed}`, passed: crashed && !halfExposed && stageExists && committed, evidence: root });
    const same = await publishLive(result, config, root);
    edition.inputHash = "fault-revised";
    result.runId = "faultrevision";
    const revised = await publishLive(result, config, root);
    const revisionDir = path.join(root, issueDate.slice(0, 4), `${edition.issueId}__rev-faultrevision`);
    const revisionExists = await (await import("node:fs/promises")).stat(path.join(revisionDir, "complete.json")).then(() => true).catch(() => false);
    cases.push({ id: "publish-revision", name: "同期重编排与修订", expected: "相同输入复用，变化后独立修订", actual: `same=${same[0] === finalDir}; revision=${revised[0] === revisionDir}; exists=${revisionExists}`, passed: same[0] === finalDir && revised[0] === revisionDir && revisionExists, evidence: root });
  } catch (error) {
    cases.push({ id: "atomic-publish", name: "多文件出版中断", expected: "不暴露半份成稿", actual: String(error), passed: false, evidence: dir });
  }

  // 8. 时间边界：[issueDate 08:00+08 - 7d, issueDate 08:00+08)。
  try {
    const window = issueWindow("2026-11-30", 7, "08:00");
    const before = Date.parse("2026-11-30T07:59:59+08:00");
    const atStart = Date.parse("2026-11-23T08:00:00+08:00");
    const atEnd = Date.parse("2026-11-30T08:00:00+08:00");
    const passed = Date.parse(window.start) === atStart && Date.parse(window.end) === atEnd && before < atEnd;
    cases.push({ id: "window-boundary", name: "七期窗口边界", expected: "[2026-11-23T08:00+08, 2026-11-30T08:00+08)", actual: `${window.start} → ${window.end}`, passed, evidence: "src/lib/time.ts" });
  } catch (error) {
    cases.push({ id: "window-boundary", name: "七期窗口边界", expected: "边界正确", actual: String(error), passed: false, evidence: dir });
  }


  // 9. 术语闭环：8 次/2 类信源才建议；确认后 active，忽略后 muted，未确认不启用。
  try {
    const rows = Array.from({ length: 8 }, (_, index) => ({
      term: "BCI",
      normalized: "bci",
      topicId: "neurosurgery",
      itemId: `fixture-${index}`,
      sourceId: index % 2 ? "pubmed" : "brainmed",
      sourceType: index % 2 ? ("academic" as const) : ("industry_media" as const),
      issueDate: "2026-12-10",
      createdAt: new Date().toISOString()
    }));
    const suggestions = evaluateTermRows(rows, { windowDays: 56, minOccurrences: 8, minSourceTypes: 2, crossTopicMinTopics: 2 });
    const baseWatchlist = { terms: [], muted: [] as string[] };
    const accepted = applySuggestionToWatchlist(baseWatchlist, suggestions[0], true);
    const rejected = applySuggestionToWatchlist(baseWatchlist, suggestions[0], false);
    const passed = suggestions.length === 1 && accepted.changed && accepted.watchlist.terms[0]?.active === true && rejected.changed && rejected.watchlist.muted[0] === "bci";
    cases.push({ id: "term-loop", name: "术语建议→确认→生效", expected: "≥8 次且 ≥2 类信源才建议；确认 active，忽略 muted", actual: `suggestions=${suggestions.length}; accepted=${accepted.watchlist.terms.length}; muted=${rejected.watchlist.muted.join(",")}`, passed, evidence: "src/terms/index.ts" });
  } catch (error) {
    cases.push({ id: "term-loop", name: "术语建议→确认→生效", expected: "闭环正确", actual: String(error), passed: false, evidence: dir });
  }

  // 10. replay 隔离：回放不得写正式事件、出版记忆或游标。
  try {
    const snapshot = async (): Promise<string> => {
      const records = await readJsonlTree(path.join("data", "events"));
      const published = await readJsonlTree(path.join("data", "published"));
      return sha256(JSON.stringify({ events: records.records.length, published: published.records.length, files: [...records.files, ...published.files].sort() }));
    };
    const before = await snapshot();
    await buildEditions({ week: "2026-11-30", config, source: "pilot", replay: true });
    const after = await snapshot();
    cases.push({ id: "replay-isolation", name: "replay 与正式任务隔离", expected: "回放不写事件/出版记忆", actual: `before=${before.slice(0, 8)}; after=${after.slice(0, 8)}`, passed: before === after, evidence: "data/events, data/published" });
  } catch (error) {
    cases.push({ id: "replay-isolation", name: "replay 与正式任务隔离", expected: "不写正式状态", actual: String(error), passed: false, evidence: dir });
  }

  const passed = cases.filter((entry) => entry.passed).length;
  const output = path.join("daily-feed", "faults", `${beijingDate()}.json`);
  await writeJsonAtomic(output, { at: new Date().toISOString(), cases, passed, failed: cases.length - passed });
  await writeTextAtomic(path.join("daily-feed", "faults", `${beijingDate()}.md`), [
    `# 故障注入验收 ${beijingDate()}`,
    "",
    "| 场景 | 预期 | 实际 | 结果 |",
    "|---|---|---|---|",
    ...cases.map((entry) => `| ${entry.name} | ${entry.expected} | ${entry.actual.replace(/\|/g, "/")} | ${entry.passed ? "通过" : "失败"} |`),
    "",
    `合计：${passed}/${cases.length} 通过。`
  ].join("\n"));
  return { cases, output, passed, failed: cases.length - passed };
}
