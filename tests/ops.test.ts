// W2 可靠性：运行记录、单步出错不中断、告警规则、数据完整性检查。不访问任何外部服务。
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const root = mkdtempSync(join(tmpdir(), "aihot-medtech-ops-"));
const here = new URL("..", import.meta.url).pathname;
cpSync(join(here, "config"), join(root, "config"), { recursive: true });
process.env.AIHOT_MEDTECH_ROOT = root + "/";

const { appendJsonl, readJsonl, writeJson } = await import("../src/lib/jsonl.ts");
const { paths } = await import("../src/lib/paths.ts");
const { bjDay } = await import("../src/lib/time.ts");
const { recordRun, step, noteRun, recentRuns } = await import("../src/ops/runs.ts");
const { computeAlerts, consecutiveFailures } = await import("../src/ops/alerts.ts");
const { checkIntegrity } = await import("../src/ops/doctor.ts");

const now = new Date();
const today = bjDay(now);
const iso = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();
const health = (sourceId: string, ok: boolean, minutesAgo: number, errors: string[] = []) => ({
  runId: `collect-${iso(minutesAgo)}`, at: iso(minutesAgo), sourceId, status: "active", ok, fetched: ok ? 10 : 0, new: ok ? 1 : 0, stale: 0, errors, ms: 100,
});

test("运行记录：每次运行都写一条；单步出错时 continue 不中断后面的步骤，整次运行记为失败", async () => {
  await recordRun("tick", async () => {
    await step("collect", async () => { throw new Error("代理断了"); }, { onError: "continue" });
    await step("judge", async () => ({ judged: 3 }), { summarize: (r) => ({ judged: r.judged }) });
    noteRun("测试");
  });
  await assert.rejects(recordRun("compose", async () => { await step("compose", async () => { throw new Error("坏了"); }); }));
  const runs = recentRuns(1);
  assert.equal(runs.length, 2);
  assert.equal(runs[0]!.ok, false);
  assert.deepEqual(runs[0]!.steps.map((s) => [s.name, s.ok]), [["collect", false], ["judge", true]]);
  assert.deepEqual(runs[0]!.steps[1]!.summary, { judged: 3 });
  assert.equal(runs[0]!.note, "测试");
  assert.equal(runs[1]!.error, "坏了");
});

test("告警：信源连续失败、所有信源网络错误（代理断开）、运行步骤出错", () => {
  const rows = [
    health("pubmed", true, 400), health("pubmed", false, 300, ["请求超时"]), health("pubmed", false, 200, ["请求超时"]), health("pubmed", false, 100, ["请求超时"]),
  ];
  // 最后一轮：所有 active 信源都是网络错误
  const ids = ["ctgov", "nature-surgery", "medtech-intelligence", "med-tech-insights", "medicaldevice-network"];
  for (const id of ids) rows.push({ ...health(id, false, 100, ["https://x：fetch failed"]), runId: rows.at(-1)!.runId });
  appendJsonl(paths.dayFile("health", today), rows);
  assert.equal(consecutiveFailures(rows as any, "pubmed"), 3);
  const codes = computeAlerts({ now }).map((a) => a.code);
  assert.ok(codes.includes("source_failing"), codes.join(","));
  assert.ok(codes.includes("network_down"), codes.join(","));
  assert.ok(codes.includes("step_failed"), codes.join(","));
});

test("告警：判断被预算打断、定时任务太久没跑、版面不足和未判断", () => {
  appendJsonl(paths.dayFile("runs", today), [{
    runId: "tick-old", cmd: "tick", pid: 1, startedAt: iso(200), endedAt: iso(199), ms: 1000, ok: true,
    steps: [{ name: "judge", ok: true, ms: 10, summary: { stoppedBy: "今天的模型调用已达上限 1500 次", failures: 6 } }],
  }]);
  const alerts = computeAlerts({ now: new Date(now.getTime() + 200 * 60_000), edition: { body: 3, unjudged: 2 } });
  const codes = alerts.map((a) => a.code);
  for (const c of ["judge_stopped", "judge_failures", "scheduler_stale", "thin_edition", "unjudged"]) assert.ok(codes.includes(c), `缺少 ${c}：${codes.join(",")}`);
});

test("数据完整性：坏行、孤立的判断结果、损坏的状态文件都能查出来", () => {
  const rawFile = paths.dayFile("raw", today);
  appendJsonl(rawFile, [{ id: "a", sourceId: "s", url: "https://x/a", title: "t", collectedAt: iso(1) }]);
  appendFileSync(rawFile, '{"id": "half-writ');
  appendFileSync(rawFile, "\n");
  appendJsonl(paths.dayFile("judged", today), [{ itemId: "a" }, { itemId: "ghost" }]);
  writeJson(paths.state("judged.json"), { a: {} });
  mkdirSync(dirname(paths.state("broken.json")), { recursive: true });
  appendFileSync(paths.state("broken.json"), "{not json");
  const checks = checkIntegrity();
  const titles = checks.map((c) => `${c.level}:${c.title}`).join("\n");
  assert.match(titles, /warn:有无法解析的行/);
  assert.match(titles, /1 条找不到原始条目，1 条不在已判断索引里/);
  assert.match(titles, /error:状态文件损坏：broken.json/);
  assert.equal(readJsonl(rawFile).length, 1); // 读取时跳过坏行
});
