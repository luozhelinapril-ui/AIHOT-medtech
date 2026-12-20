// 窗口、跨日归并、离线周回放及单期中断恢复。测试只往临时目录写。
import assert from "node:assert/strict";
import { readFile, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/lib/config.ts";
import { sha256, exists, readJsonlTree, treeHash } from "../src/lib/fsx.ts";
import { groupItem, type GroupInput } from "../src/group/index.ts";
import { verifiedChange } from "../src/collect/ctgov.ts";
import { buildEditions, publishLive } from "../src/compose/index.ts";
import { editionText } from "../src/compose/reader.ts";
import { dailyWindows, needsJudgment } from "../src/compose/daily.ts";
import type { Item } from "../src/lib/types.ts";

const config = await loadConfig();
const week = "2026-12-14";
const monday = dailyWindows(week, config);
assert.equal(monday.global.start, "2026-12-11T00:00:00.000Z");
assert.equal(monday.specialty.start, "2026-12-07T00:00:00.000Z");
assert.equal(monday.global.end, "2026-12-14T00:00:00.000Z");
assert.equal(dailyWindows("2026-12-15", config).global.start, monday.global.end);
const raw: Item = { id: "probe", sourceId: "media", sourceType: "industry_media", tier: "T2",
  url: "https://example.org", canonicalUrl: "https://example.org", ids: {}, title: "Unclassified device", topics: [],
  collectedAt: "2026-12-14T08:00:00+08:00", publishedAt: "2026-12-14T07:59:59+08:00" };
assert(needsJudgment(raw, week, config));
assert(!needsJudgment({ ...raw, publishedAt: monday.global.end }, week, config));
assert(needsJudgment({ ...raw, topics: ["uro_gyn"], publishedAt: "2026-12-10T00:00:00Z" }, "2026-12-15", config));

const old = { nct: "NCT12345678", status: "NOT_YET_RECRUITING", observedAt: "2026-12-15T00:02:00Z", lastUpdatePostDate: "2026-12-14", resultsPostedDate: "" };
const current = { ...old, status: "RECRUITING", observedAt: "2026-12-16T00:02:00Z", lastUpdatePostDate: "2026-12-15" };
assert(verifiedChange(old, current, "status_change"));
assert(!verifiedChange(old, { ...current, status: old.status }, "status_change"));
assert(!verifiedChange(old, { ...current, nct: "NCT00000000" }, "status_change"));
assert(!verifiedChange(old, current, "results_posted"));
const input: GroupInput = { itemId: "1", url: "https://example.org/one", title: "Alpha implant", publishedAt: monday.global.start, action: "regulatory_approval", market: "美国" };
const prior = groupItem(input, "ortho_spine", week, []);
const other = { ...input, itemId: "2", url: "https://example.org/two" };
assert.notEqual(groupItem({ ...other, market: "欧洲" }, "ortho_spine", week, [prior.record!]).eventId, prior.eventId);
const trial = groupItem({ ...input, identifier: old.nct, action: "trial_start" }, "neurosurgery", week, []);
const change = { ...other, identifier: old.nct, action: "trial_status_change", change: current.status };
const next = groupItem(change, "neurosurgery", "2026-12-15", [trial.record!]);
assert.equal(next.eventId, trial.eventId);
assert.equal(next.version, 2);
assert(groupItem(change, "neurosurgery", "2026-12-16", [trial.record!, next.record!]).isDuplicateVersion);
console.log("窗口、综合池、历史专题、跨市场和招募版本检查通过");

const arg = process.argv.indexOf("--snapshot");
if (arg >= 0) {
  const snapshot = path.resolve(process.argv[arg + 1]);
  const replay = () => buildEditions({ config, week, source: "live", snapshot, replay: true });
  const result = await replay();
  assert.equal((await replay()).runId, result.runId);
  const all = result.editions.flatMap(e => e.items);
  assert.equal(result.editions.length, 5);
  assert.equal(new Set(all.map(i => i.eventId + "|" + i.eventVersion)).size, all.length);
  for (const edition of result.editions) {
    assert.equal(edition.headlineItemId, edition.highlightIds?.[0]);
    assert(!edition.headlineItemId || edition.itemIds.includes(edition.headlineItemId));
    assert.deepEqual(edition.sections.flatMap(s => s.itemIds).sort(), [...edition.itemIds].sort());
  }
  for (const [index, id] of [[0, "49c1b26ccbddde3d"], [1, "0e817b15fa3f59a6"], [2, "dc63588bc29f9313"], [4, "a46c5091320e386a"], [4, "16f9bb5a5ac8ad88"], [4, "44c6f2a53e10c24e"]] as const) {
    assert(result.editions[index].itemIds.includes(id), "漏报 " + id);
  }
  assert.equal(all.find(i => i.itemId === "dc63588bc29f9313")?.eventVersion, 2);
  assert(all.find(i => i.itemId === "49c1b26ccbddde3d")?.weekend);
  for (const name of ["LimiFlex", "Spectrumedics", "Contego"]) assert.equal(all.filter(i => i.summary.includes(name)).length, 1, name);
  assert(!all.some(i => /电动牙刷|义齿类型|谵妄|间歇性直立化/.test(i.title)));
  const start = process.cwd();
  const dir = await mkdtemp(path.join(os.tmpdir(), "weekly-recovery-"));
  try {
    await mkdir(path.join(dir, "data"));
    for (const folder of ["raw", "judged", "health", "enriched", "briefs", "verification"]) {
      if (!await exists(path.join(snapshot, "data", folder))) continue;
      await symlink(path.join(snapshot, "data", folder), path.join(dir, "data", folder));
    }
    process.chdir(dir);
    for (const expected of result.editions) {
      const build = () => buildEditions({ config, week, source: "live", issueDate: expected.issueDate, replay: false });
      const one = await build();
      assert.deepEqual(one.editions[0].items, expected.items);
      process.env.AIHOT_FAULT = "publish-crash";
      await assert.rejects(publishLive(one, config), /fault injection/);
      delete process.env.AIHOT_FAULT;
      assert(!await exists(path.join("daily-feed", "2026", expected.issueId, "complete.json")));
      const paths = await publishLive(await build(), config);
      assert(await exists(path.join(paths[0], "reader.html")));
      const manifest = JSON.parse(await readFile(path.join(paths[0], "complete.json"), "utf8"));
      assert.equal(manifest.reader, "reader.txt");
      assert(manifest.files.includes(manifest.reader));
      if (config.selection.report.mobile.depth) {
        const audit = JSON.parse(await readFile(path.join(paths[0], "internal/verification.json"), "utf8"));
        assert.equal(audit.length, expected.briefCandidateIds?.length);
        for (const row of audit) if (expected.highlightIds?.includes(row.itemId)) {
          assert(row.sections.length > 1);
          for (const section of row.sections) assert(section.references.length && section.references[0].url);
        }
      }
      const reader = await readFile(path.join(paths[0], manifest.reader), "utf8");
      assert.equal(reader, editionText(one.editions[0]));
      assert.equal(sha256(reader), manifest.hashes.text);
      const before = await treeHash("daily-feed");
      assert.deepEqual(await publishLive(await build(), config), paths);
      assert.equal((await treeHash("daily-feed")).hash, before.hash);
    }
    const hashes = await treeHash("daily-feed");
    const live = await buildEditions({ config, week, source: "live", replay: false });
    await publishLive(live, config);
    assert.equal((await treeHash("daily-feed")).hash, hashes.hash);
    assert.equal((await readJsonlTree("data/published")).records.length, all.length);
    console.log("五期单日中断、恢复、重复执行、整周重跑均通过，刊出记录", all.length);
  } finally {
    process.chdir(start);
    delete process.env.AIHOT_FAULT;
    await rm(dir, { recursive: true, force: true });
  }
}
