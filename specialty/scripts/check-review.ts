// 离线回归。比较同一批定稿的核验请求，保留原始行号，不调用模型。
import assert from "node:assert/strict";
import path from "node:path";
import { loadConfig } from "../src/lib/config.ts";
import { readJsonlTree } from "../src/lib/fsx.ts";
import type { BriefRecord } from "../src/lib/brief.ts";
import { buildEditions } from "../src/compose/index.ts";
import { informationErrors, preflightErrors, depthErrors } from "../src/judge/depth-evidence.ts";
import { ModelClient } from "../src/judge/model.ts";
import { reviewReferences, verifyDraft } from "../src/judge/depth.ts";
import { reviewInput } from "../src/judge/review-input.ts";

const reject = (text: string, source: string) => assert(informationErrors(text, [source]).length, text);
reject("系统获 FDA 510(k) 许可", "The FDA cleared this device. Its study had 510 patients.");
reject("系统获 FDA 许可", "The system received CE marking.");
reject("设备取得 CE 认证", "The device received FDA clearance.");
reject("设备获 FDA 批准", "The device received FDA 510(k) clearance.");
reject("随机对照试验", "A non-randomized prospective study.");
reject("回顾性研究证明手术降低复发风险", "This was a retrospective review.");
reject("已完成收购", "The investor has an option to acquire the company.");
reject("机器人已完成部署", "The robots were delivered and scheduled for installation.");
assert.deepEqual(informationErrors("公司尚未完成收购", ["An option to acquire the company."]), []);
assert.deepEqual(informationErrors("设备获 FDA 许可", ["The device received FDA clearance."]), []);
console.log("临床设计、因果、监管、交易与部署核验通过");

const pos = process.argv.indexOf("--snapshot");
if (pos >= 0) {
  const week = "2026-12-14", snapshot = process.argv[pos + 1];
  const config = await loadConfig();
  const limits = config.selection.budget.reviewContext;
  assert(limits);
  const result = await buildEditions({ week, config, snapshot, source: "live", replay: true });
  const entries = await readJsonlTree(path.join(snapshot, "data", "briefs", week));
  const saved = new Map((entries.records as BriefRecord[]).map(r => [r.inputHash, r.brief]));
  const items = result.editions.flatMap(e => e.items);
  let reviews = 0, sections = 0, citations = 0, fullBytes = 0, compactBytes = 0;
  const contexts = result.depthContexts!;
  const cached = process.argv.includes("--cached-samples");
  const client = new ModelClient({ models: config.models, offline: true, maxCallsPerDay: 0 });
  const stats = { calls: 0, cacheHits: 0 };
  let direct = 0, recovered = 0;
  for (const [id, ctx] of contexts) {
    const candidate = result.candidates.find(c => c.itemId === id)!;
    const item = items.find(i => i.itemId === id)!;
    const brief = saved.get(ctx.key)!;
    assert(brief?.review && result.verifiedIds?.has(id), id);
    assert.deepEqual(depthErrors(item, candidate, brief, ctx, config), [], id);
    assert(depthErrors(item, candidate, { ...brief, title: brief.title + " 99%" }, ctx, config).length);
    assert(depthErrors(item, candidate, { ...brief, body: brief.body + "追加内容" }, ctx, config).length);
    assert(depthErrors(item, candidate, brief, { ...ctx, key: ctx.key + "x" }, config).length);
    const draft = { title: brief.title, paragraphs: brief.review.paragraphs };
    const old = reviewInput(ctx, candidate, draft);
    const packet = reviewInput(ctx, candidate, draft, limits);
    if (cached && /^(6f71|e113|3f0f)/.test(id)) {
      const verify = (p: typeof packet) => verifyDraft(item, candidate, ctx, config, client, stats, draft, p);
      const first = await verify(packet);
      if (first.misplaced) {
        assert(!first.brief && first.errors.some(reason => reason.includes("510")));
        assert((await verify(old)).brief, id);
        recovered++;
      } else {
        assert(first.brief, id);
        direct++;
      }
    }
    const body = JSON.parse(packet.input);
    const unchanged = JSON.parse(old.input);
    assert.deepEqual(unchanged.sources, ctx.source);
    assert.deepEqual(body.paragraphs, unchanged.paragraphs);
    assert.equal(body.title, unchanged.title);
    assert.equal(reviewInput(ctx, candidate, draft, limits, true).ids.size, ctx.lines.length);
    for (const row of ctx.source) {
      if (row.source === "核对" || !["industry_media", "company_source"].includes(candidate.raw!.sourceType))
        assert(packet.ids.has(row.id));
      if (packet.ids.has(row.id)) assert.equal(body.sources[row.source][row.id], row.text);
    }
    const [titleRefs, ...paragraphRefs] = brief.review.refs;
    const verdict = { ok: true, reason: "", titleRefs, paragraphRefs };
    assert.deepEqual(reviewReferences(ctx, verdict, draft.paragraphs, packet.ids), { refs: brief.review.refs });
    const hidden = ctx.source.find(row => !packet.ids.has(row.id));
    if (hidden) assert("error" in reviewReferences(ctx, { ...verdict, titleRefs: [hidden.id] }, draft.paragraphs, packet.ids));
    for (const ids of brief.review.refs) {
      for (const ref of ids) assert(packet.ids.has(ref), `${id} 缺失原引文 ${ref}`);
      citations += ids.length;
      sections++;
    }
    if (item.registryStatus === "RECRUITING")
      assert(preflightErrors(item, ["研究完成招募，试验已结束"], ctx).length);
    if (item.registryStatus === "COMPLETED")
      assert(preflightErrors(item, ["研究方案已完成，仍在招募"], ctx).length);
    const bytes = (input: string) => Buffer.byteLength(config.depthPrompts!.check) + Buffer.byteLength(input);
    fullBytes += bytes(old.input);
    compactBytes += bytes(packet.input);
    reviews++;
  }
  if (cached) {
    assert.deepEqual([direct, recovered, stats.calls, stats.cacheHits], [2, 1, 0, 4]);
    console.log({ direct, recovered, ...stats });
  }
  assert.equal(reviews, 28);
  assert(compactBytes < fullBytes);
  console.log({ reviews, sections, citations, fullBytes, compactBytes });
}
