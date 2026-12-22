// node scripts/check-mobile.ts [--snapshot data/snapshots/pilot-v2.5-20261214]
import assert from "node:assert/strict";
import { loadConfig } from "../src/lib/config.ts";
import { archivedBriefKey, briefKey, extractBrief, publishable, conciseCopy } from "../src/lib/brief.ts";
import { buildEditions, type Candidate } from "../src/compose/index.ts";
import { highlights, highlightIds } from "../src/compose/highlights.ts";
import { restGroups, editionMarkdown, editionText, readerHtml, readerText } from "../src/compose/reader.ts";
import { traceReplay } from "../src/probe/replay.ts";
import { briefErrors, judgeBriefs } from "../src/judge/briefs.ts";
import { claimErrors, depthErrors, reviewDigest, sourceFor } from "../src/judge/depth-evidence.ts";
import { commercialInput } from "../src/judge/commercial.ts";
import { inferEventType } from "../src/judge/prefilter.ts";
import { needsJudgment } from "../src/compose/daily.ts";
import type { Item, EditionItem } from "../src/lib/types.ts";

const config = await loadConfig();
const limits = config.selection.report.mobile;
const event = { title: "Supplier announces acquisition", body: "Select country\nFrance\nItaly\nSupplier announces acquisition\nDevice assets transfer today." };
assert.equal(commercialInput(event, 100), "Device assets transfer today.");
assert.equal(inferEventType("Clinic installs 12 robotic surgical systems"), "commercial_milestone");
assert.equal(inferEventType("Manufacturer closes $23 Million Series C financing"), "financing");
assert.equal(inferEventType("Surgeon feedback after a simulated procedure"), "research");
assert.equal(inferEventType("Device recall following acquisition by supplier"), "recall_safety");
const sample = (itemId: string, eventType: string, summary: string): EditionItem =>
  ({ itemId, eventType, title: "测试稿", summary, specialties: ["眼科"] } as EditionItem);
const pick = (items: EditionItem[]) => highlightIds(items, "t",
  new Map(items.map(i => [i.itemId, { topicIds: ["t"] } as Candidate])), config.selection.report);
assert.deepEqual(pick([]), []);
const low = [
  sample("enroll", "trial_start", "200 例患者，目标是降低眼压"),
  sample("status", "trial_status_change", "入组 40 例，已完成招募"),
  sample("survey", "research", "35 例患者问卷显示眼压改善"),
  sample("minor", "research", "1 例患者眼压降低"),
  sample("early", "research", "40 例患者参加随访"),
  sample("mou", "m_and_a", "签署收购意向书"),
  sample("pending", "regulatory_approval", "尚未获 FDA 许可")
];
assert.deepEqual(pick(low), []);
const resultItem = sample("result", "research", "80 例患者眼压降低");
const deals = ["a","b","c"].map(id => sample(id, "financing", "完成新一轮融资"));
assert.deepEqual(pick([...low, resultItem]), ["result"]);
assert.deepEqual(pick([...deals, resultItem]), limits.depth ? ["result","a","b","c"] : ["a","b","result"]);
if (limits.depth) {
  const reject = (claim: string, source: string) => assert(claimErrors(claim, [source]).length, claim);
  const arms = "试验组与对照组的成功率分别为78.8%和61.2%，达到非劣效终点。";
  reject("试验组与对照组的成功率分别为61.2%和78.8%。", arms);
  reject("试验组已证明显著优于对照组。", arms);
  reject("2年成功率108/140（78.8%）", "入组140例，2年完成评估者108/137（78.8%）");
  reject("失血量112毫升", "手术时间112分钟。");
  reject("偏差2.5度", "偏差−2.5度");
  reject("18×16任务成功率95.5%", "16次测试，18×18任务成功率95.5%");
  reject("临床有效率95.5%", "18×18网格任务点选成功率95.5%");
  assert.deepEqual(claimErrors("点选成功率95.5%，不能称临床有效率", ["18×18网格任务点选成功率95.5%"]), []);
  reject("成功率从95.5%升至40.0%", "成功率从40.0%升到95.5%");
  reject("以5亿欧元收购", "到2030年规模达5亿欧元是集团目标。");
  reject("8000万美元购买手术机器人", "向手术机器人项目投入8000万美元");
  reject("2次放电均实现完全电隔离", "Isolation in all patients with 2 applications.");
  reject("投资8000万美元", "will invest up to $80 million");
  reject("最高8000万欧元", "up to $80 million");
  reject("首付最高4亿美元", "最高4亿美元里程碑款。");
  reject("最高4.34亿美元，另有4亿美元里程碑款", "净现金对价4.34亿美元，另有最高4亿美元里程碑款");
  assert.deepEqual(claimErrors("投资最高8000万美元", ["will invest up to $80 million"]), []);
  assert.deepEqual(claimErrors("31例患者使用一次性器械", ["Thirty-one patients used single-use devices."]), []);
  const latest = ["净现金对价4.34亿美元，另有最高4亿美元里程碑款。"];
  assert(claimErrors("最高8.35亿美元", ["最高8.35亿美元", ...latest], latest).length);
  assert.deepEqual(claimErrors(latest[0], latest, latest), []);
  const trial = { ...sample("recruit", "trial_start", "登记招募"), title: "植入式脑机接口", registryStatus: "RECRUITING" };
  assert.deepEqual(pick([{ ...trial, registryStatus: "NOT_YET_RECRUITING" }]), []);
  assert.deepEqual(pick([resultItem, trial]), ["result", "recruit"]);
}
assert(!publishable({ title: "短标题", body: "长".repeat(limits.bodyChars + 1) }, limits));
assert(!publishable({ title: "长".repeat(limits.titleChars), body: "长".repeat(limits.bodyChars) }, limits));
assert(!publishable({ title: "短标题", body: "" }, limits));
assert(!publishable({ title: "短\n标题", body: "正文" }, limits));
const caution = { title: "研究报告", body: "患者疼痛降低。但未达到主要终点。" };
assert(!publishable(conciseCopy(caution, resultItem, { ...limits, bodyChars: 8 }), { ...limits, bodyChars: 8 }));
const late: Item = { id: "x", sourceId: "test", sourceType: "industry_media", tier: "T2",
  url: "https://example.org", canonicalUrl: "https://example.org", ids: {}, collectedAt: "2026-12-19T00:00Z", title: "Supplier acquired", publishedAt: "2026-12-15T08:00:00Z",
  extra: { indexAt: "2026-12-16T00:00:00Z", reconstruction: true } };
assert(!needsJudgment(late, "2026-12-16", config));
assert(needsJudgment(late, "2026-12-17", config));
assert(!needsJudgment({ ...late, extra: { ...late.extra, indexAt: "bad date" } }, "2026-12-17", config));
const fixture = { title: "拟收购", summary: "双方签署协议。达到里程碑后拥有收购选择权。" } as EditionItem;
assert(!extractBrief(fixture, { ...limits, bodyChars: 11 }).body);
assert.notEqual(archivedBriefKey(fixture, limits.archivedV23!), archivedBriefKey({ ...fixture, evidence: "不同原文" }, limits.archivedV23!));
assert.notEqual(briefKey(fixture, limits), briefKey({ ...fixture, summary: "签约后。" }, limits));
console.log("商业动作、正文定位、索引截点、空刊与条件保留通过");

const pos = process.argv.indexOf("--snapshot");
if (pos >= 0) {
  const snapshot = process.argv[pos + 1], week = "2026-12-14";
  const make = () => buildEditions({ week, snapshot, config, source: "live", replay: true });
  const result = await make();
  assert.equal(result.runId, (await make()).runId);
  const { summary } = traceReplay(result, config);
  const candidates = new Map(result.candidates.map(c => [c.itemId, c]));
  const html = readerHtml(result.editions);
  const all = result.editions.flatMap(e => e.items);
  assert.equal(result.editions.length, 5);
  const featured = result.editions.flatMap(highlights);
  for (const e of result.editions) {
    const top = highlights(e), groups = restGroups(e);
    assert.equal(top[0]?.itemId, e.headlineItemId);
    assert(top.length <= limits.maxHighlights);
    assert((e.briefCandidateIds?.length ?? 0) <= limits.maxHighlights);
    const rendered = editionText(e), md = editionMarkdown(e);
    assert(!/[<>#*]|先读|再读|查看全刊|https?:\/\//.test(rendered));
    assert.equal((md.match(/\[(?:补采·)?(?:晚到·)?原文\]\(<https?:\/\//g) ?? []).length, top.length);
    assert.equal((rendered.match(/〔/g) ?? []).length, top.length);
    const trials = top.filter(i => /^trial_(start|status_change)$/.test(i.eventType ?? ""));
    assert(trials.length <= (limits.depth?.maxRegistrations ?? 0));
    assert(trials.every(i => ["RECRUITING", "COMPLETED"].includes(i.registryStatus!)));
    if (limits.depth && top.length) assert(rendered.includes("01｜"));
    assert(!editionText({ ...e, highlightIds: [] }).includes("〔"));
    assert(editionText({ ...e, highlightIds: [] }).includes("暂无精选"));
    const flat = [...top, ...Array.from(groups.values()).flat()];
    assert.deepEqual(flat.map(i => i.itemId).sort(), [...e.itemIds].sort());
    assert.equal((groups.get("器械安全")?.length ?? 0), e.items.filter(i => i.eventType === "recall_safety").length);
    assert(!top.some(i => i.eventType === "recall_safety"));
    for (const item of flat) {
      assert.equal(html.split('data-item="' + item.itemId + '"').length, 2);
      assert(html.includes(item.url.replaceAll("&","&amp;")));
      if (item.region !== "未知") assert(item.market?.evidence);
      const indexAt = candidates.get(item.itemId)?.raw?.extra?.indexAt;
      if (indexAt) assert(Date.parse(String(indexAt)) < Date.parse(e.windowEnd));
    }
    for (const i of top) {
      assert(i.brief && publishable(i.brief, limits), i.itemId);
      assert(rendered.includes(i.brief.title) && md.includes(i.url));
      assert((i.brief.review?.paragraphs ?? [i.brief.body]).every(s => rendered.includes(s)));
      if (limits.depth) {
        const ctx = result.depthContexts!.get(i.itemId)!;
        assert.deepEqual(depthErrors(i, candidates.get(i.itemId)!, i.brief, ctx, config), [], i.itemId);
        assert(ctx.role === "lead" ? i.itemId === e.headlineItemId : i.itemId !== e.headlineItemId);
        if (ctx.primary) assert(md.includes(ctx.primary.url));
      } else if (i.brief.mode === "judged") assert.deepEqual(briefErrors(i, candidates.get(i.itemId)!, i.brief, config), [], i.itemId);
    }
  }
  assert.equal(readerText(result.editions), result.editions.map(editionText).join("\n"));
  const friday = result.editions[4];
  for (const section of ["眼科", "口腔", "整形"]) assert(friday.items.some(item => item.specialties.includes(section)));
  const deal = friday.items.find(i => i.itemId.startsWith("44c6"))!;
  assert(briefErrors(deal, candidates.get(deal.itemId)!, { title: "投资", body: "已获收购选择权。" }, config).includes("遗漏收购条件"));
  assert(briefErrors(deal, candidates.get(deal.itemId)!, { title: "投资 8000 万美元", body: "已收购该公司。" }, config).length >= 2);
  const stomach = all.find(i => i.itemId.startsWith("6160"))!;
  assert(briefErrors(stomach, candidates.get(stomach.itemId)!, { title: "试点研究", body: "30 例半年体重下降 8.7%，未显著超过 5%。" }, config).includes("分析集不一致"));
  const trap = structuredClone(result.editions[4]);
  trap.highlightIds = [deal.itemId];
  const lead = highlights(trap)[0];
  lead.brief = { title: "安全检查", body: "正文", mode: "extract" };
  lead.url = "javascript:alert(1)";
  lead.brief!.body = "<img src=x onerror=alert(1)>";
  assert(!/javascript:|<img src=/.test(readerHtml([trap])));
  assert(!/javascript:|<img src=/.test(editionMarkdown(trap)));
  if (all.some(i => i.itemId.startsWith("6918"))) {
    assert.deepEqual([all.length, summary.independentEvents, summary.business.independent], [80,79,7]);
    assert.deepEqual(summary.mobile.map(m => m.planned), limits.depth ? [5,6,5,5,7] : [3,3,2,2,3]);
    assert.equal(summary.mobile.reduce((sum, day) => sum + day.safety, 0), 11);
    if (limits.depth && snapshot.includes("pilot-v2.4")) {
      assert.equal(featured.length, 0, "旧版短稿没有分段核对记录");
    } else if (limits.depth && (snapshot.includes("pilot-v2.5") || featured.length)) {
      assert.deepEqual(summary.mobile.map(m => m.visible), [5,6,5,5,6]);
      assert(summary.mobile.every(m => !m.belowTarget && m.verified === m.planned && m.visibleChars <= limits.depth!.maxIssueChars));
      assert.equal(summary.business.featured, 7);
      assert.equal(featured.filter(i => i.brief?.review?.primary).length, 9);
      for (const section of ["眼科", "口腔", "整形"]) assert(highlights(friday).some(i => i.specialties.includes(section)));
      const get = (prefix: string) => featured.find(i => i.itemId.startsWith(prefix))!;
      const patient = get("6f71");
      const ctx = result.depthContexts!.get(patient.itemId)!;
      const check = (b: NonNullable<typeof patient.brief>) => depthErrors(patient, candidates.get(patient.itemId)!, b, ctx, config);
      assert(patient.brief!.body.includes("108/137") && patient.brief!.body.includes("79/129") && patient.brief!.body.includes("非劣"));
      assert(get("e113").brief!.body.includes("4.34 亿美元") && get("e113").brief!.body.includes("最高 4 亿美元"));
      assert(!readerText(result.editions).includes("8.35") && !html.includes("8.35 亿美元"));
      assert(get("3f0f").brief!.body.includes("18×18") && get("3f0f").brief!.body.includes("2 名"));
      assert(deal.brief!.body.includes("最高") && deal.brief!.body.includes("里程碑") && /选择权|选择收购/.test(deal.brief!.body));
      assert(check({ ...patient.brief!, review: undefined }).length);
      assert(check({ ...patient.brief!, title: "事后改题" }).length);
      const broken = structuredClone(patient.brief!);
      const proof = broken.review!;
      proof.refs[0] = [ctx.lines.length + 1];
      proof.digest = reviewDigest(ctx.key, broken.title, proof.paragraphs, proof.refs);
      assert(check(broken).includes("缺失或越界的引文编号"));
      assert.equal(sourceFor([ctx.primary!], patient, ctx.primary!.availableBy), undefined);
      assert.equal(sourceFor([ctx.primary!], { ...patient, url: "https://example.net/" }, result.editions[0].windowEnd), undefined);
      assert.equal(result.verifiedIds?.size, 28);
      assert.deepEqual(await judgeBriefs(week, result, config, { offline: true, maxCalls: 0 }),
        { written: 0, existing: 28, calls: 0, cacheHits: 0, fallback: [] });
    } else if (!limits.depth && (snapshot.includes("pilot-v2.4") || featured.some(i => i.brief?.mode === "judged"))) {
      assert.deepEqual(summary.mobile.map(m => m.visible), [3,3,2,2,3]);
      assert.equal(summary.business.featured, 6);
      assert.equal(featured.filter(i => i.brief?.mode === "judged").length, 13);
      for (const section of ["眼科", "口腔"]) assert(highlights(friday).some(item => item.specialties.includes(section)));
      assert(deal.brief?.body.includes("最高") && deal.brief.body.includes("选择权"));
      const article = (prefix: string) => featured.find(i => i.itemId.startsWith(prefix))!.brief!;
      assert(article("7685").body.includes("1–2 cm") && article("7685").body.includes("不劣于"));
      assert(article("caff").body.includes("将新增") && article("caff").body.includes("计划"));
      assert(article("0fbf").body.includes("观察") && article("0fbf").body.includes("21 例 36 眼"));
      assert(article("3f0f").body.includes("两名") && article("3f0f").body.includes("95.5%"));
    }
    for (const [day,id] of [[1,"caff"],[3,"6918"],[4,"ab1c"],[4,"6c5e"]] as const) {
      const item = result.editions[day].items.find(i => i.itemId.startsWith(id));
      assert(item);
      if (day > 1) assert(item.late && item.reconstruction);
    }
    assert(!all.some(i=>i.itemId.startsWith("cd29")));
  }
  console.log("主读、分组、来源、数字、跨期去重与历史可见性检查通过", summary.mobile);
}

// 三段式只做单期样稿，跨科使用日窗口，不把其他专科的七天旧稿捞回来。
{
  const { placement } = await import("../src/compose/daily.ts");
  const { threePartSections } = await import("../src/compose/three-part.ts");
  const rich = await loadConfig(true);
  const cross = { title: "Registration", writing: { titleZh: "登记" }, summary: "", publishedAt: "2026-12-21T00:00:00Z", topicIds: ["orthopedics"],
    structure: { eventType: "trial_start" } } as unknown as Candidate;
  assert.equal(placement(cross, "2026-12-22", "general_uro_gyn", config), undefined);
  assert.equal(placement(cross, "2026-12-22", "general_uro_gyn", rich), "global");
  assert.equal(placement(cross, "2026-12-23", "cardio_interventional", rich), undefined);
  assert.equal(placement(cross, "2026-12-22", "orthopedics", rich), "specialty");
  const items: EditionItem[] = [
    { ...sample("g","financing",""), placement:"global", score:80 },
    { ...sample("d","research",""), placement:"specialty", score:74 },
    { ...sample("f","trial_start",""), placement:"global", score:76 },
    { ...sample("a","research",""), placement:"frontier", score:71 }
  ];
  assert.deepEqual(threePartSections(items,rich).map(s=>s.itemIds), [["g"],["d"],["f","a"]]);
  const limited = { ...rich, threePart: { general:1, specialty:1, flash:1 } };
  assert.deepEqual(threePartSections(items,limited).flatMap(s=>s.itemIds), ["g","d","f"]);
}
