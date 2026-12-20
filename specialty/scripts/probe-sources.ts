// 显式试采候选源。按期刊窗口日期首尾包含（北京时间每天 08:00 至次日 08:00）。
// node --use-env-proxy scripts/probe-sources.ts --from 2026-11-20 --to 2026-12-17 --source eyeworld,dental-tribune
import { parseArgs } from "node:util";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/lib/config.ts";
import { addDays, beijingDate, issueWindow } from "../src/lib/time.ts";
import { appendJsonl, writeJsonAtomic } from "../src/lib/fsx.ts";
import { collectSource } from "../src/collect/index.ts";
import type { CollectContext, RawItem } from "../src/collect/common.ts";
import type { SourceHealth } from "../src/lib/types.ts";

const { values } = parseArgs({ options: { from: { type: "string" }, to: { type: "string" }, source: { type: "string" } } });
const { from, to, source } = values;
const validDay = (d: string) => /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) && addDays(d, 0) === d;
if (!source || !from || !to || !validDay(from) || !validDay(to) || to < from) {
  throw Error("需要 --source id1,id2 --from YYYY-MM-DD --to YYYY-MM-DD，按北京时间 08:00 起算，含结束日");
}
const config = await loadConfig();
const selected = [...new Set(source.split(",").map(id => id.trim()))].map(id => {
  const src = config.sources.find(s => s.id === id);
  if (!src || src.status !== "probe" || !["rss", "web_list", "openfda"].includes(src.kind)) {
    throw Error(`${id} 不是可试采的候选源`);
  }
  return src;
});
const now = new Date();
const collectionDate = beijingDate(now);
const root = await mkdtemp(path.join(tmpdir(), "aihot-probe-"));
const data = path.join(root, "data");
const ctx: CollectContext = {
  collectionDate, runId: path.basename(root), mode: "backfill",
  from: issueWindow(from, 0).start, to: issueWindow(addDays(to, 1), 0).end,
  calendar: config.calendar, sources: config.sources, now,
  snapshotRoot: path.join(data, "snapshots")
};
const seen = new Map<string, RawItem>();
const sources: SourceHealth[] = [];
console.log(`候选源隔离回填目录 ${root}`);
for (const src of selected) {
  const { items, health } = await collectSource(src, ctx, config.queries);
  for (const item of items) {
    if (seen.has(item.id)) {
      health.duplicates++;
      continue;
    }
    item.extra = { ...item.extra, reconstruction: true, probeRunId: ctx.runId };
    seen.set(item.id, item);
  }
  sources.push(health);
  await writeJsonAtomic(path.join(data, "health", collectionDate, ctx.runId + "-" + src.id + ".json"), health);
  console.log(src.id, health.status, health.parsed, health.validDates, health.pagination.pages, health.error ?? health.pagination.reason ?? "");
}
const [year, month, day] = collectionDate.split("-");
const rows = [...seen.values()].sort((a, b) => (a.publishedAt ?? "").localeCompare(b.publishedAt ?? "") || a.id.localeCompare(b.id));
await appendJsonl(path.join(data, "raw", year, month, day + ".jsonl"), rows);
await writeJsonAtomic(path.join(data, "health", collectionDate, "latest.json"), {
  runId: ctx.runId, collectionDate, mode: "backfill", reconstruction: true,
  from: ctx.from, toExclusive: ctx.to, configHash: config.configHash, sources, newItems: rows.length
});
if (sources.some(s => s.status === "blocked" || s.status === "error")) process.exitCode = 1;
