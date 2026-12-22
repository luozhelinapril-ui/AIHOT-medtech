// 离线单元检查。附 --archive [项目目录] 用该目录 raw、judged 回放四周，--list 可打印来源。
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { buildEditions } from "../src/compose/index.ts";
import { loadConfig } from "../src/lib/config.ts";
import { addDays, inRange } from "../src/lib/time.ts";
import { inferEventType, inferItemEventType, inferRegion, inferSpecialties, inferTopics, prefilter, selectionTrack } from "../src/judge/prefilter.ts";

const config = await loadConfig();
for (const [text, topic, specialty] of [
  ["Dental implant navigation", "ophthalmology", "口腔"],
  ["Spinal navigation", "ortho_spine", "骨科与脊柱"],
  ["乳房切除术", "general_uro_gyn", "普外与腔镜"],
  ["乳房切除术后乳房重建假体", "ophthalmology", "整形"],
  ["Pressure ulcer wound dressing", "general_uro_gyn", "创面"],
  ["Focused ultrasound for skin laxity", "ophthalmology", "整形"],
  ["Hexiris silicone implant for glaucoma", "ophthalmology", "眼科"],
  ["Endovascular Stentrode deployment", "neurosurgery", "神经外科"],
  ["Neurovascular thrombectomy", "cardio_interventional", "介入与血管"],
  ["Cochlear implant", "general_uro_gyn", "耳鼻喉"],
  ["Ophthalmic findings following endoscopic sinus surgery", "general_uro_gyn", "耳鼻喉"],
  ["Kidney stone platform", "general_uro_gyn", "泌尿"],
  ["Robotic hysterectomy", "general_uro_gyn", "妇科"]
]) {
  assert.deepEqual(inferTopics(text), [topic], text);
  assert.deepEqual(inferSpecialties(text), [specialty], text);
  assert(config.taxonomy.topics[topic].includes(specialty));
}
for (const legacy of ["general_mis", "uro_gyn"]) assert.deepEqual(inferTopics("Surgical device", [legacy]), ["general_uro_gyn"]);
assert.deepEqual(inferSpecialties("3D-Printed Guides for Soft-Tissue Surgery\nLocal anesthesia", ["口腔", "ophthalmology"]), ["口腔"]);
assert.deepEqual(inferTopics("Unclassified device", ["ortho_spine", "ophthalmology"]), ["综合"]);

for (const [title, event] of [
  ["Medivis Partners to Commercialize Medivis ARLoupes", "partnership"],
  ["SonoMotion raises $76m to advance kidney stone platform", "financing"],
  ["Medtronic completes Contego Medical tuck-in", "m_and_a"],
  ["Embolic protection device obtains CE mark", "regulatory_approval"],
  ["Device still seeks FDA approval", "research"],
  ["Safety of investigator-led treatment", "research"],
  ["Recall of product with FDA approval", "recall_safety"],
  ["Manufacturer launches new robotic platform", "product_launch"],
  ["Manufacturer launches pivotal trial", "trial_start"],
  ["Trial results demonstrate efficacy", "trial_result"],
  ["Completes patient enrollment", "trial_status_change"]
]) assert.equal(inferEventType(title), event, title);
for (const [stream, expected] of [["new_registration", "trial_start"], ["status_change", "trial_status_change"], ["results_posted", "trial_result"]]) {
  const event = inferItemEventType({ title: "Safety and effectiveness", sourceId: "ctgov", sourceType: "clinical_trial_registry", extra: { stream } });
  assert.equal(event, expected);
  assert.equal(selectionTrack(event), "clinical");
}
assert.equal(selectionTrack("partnership"), "commercial");
assert.equal(inferItemEventType({ title: "Device X", sourceId: "fda-510k", sourceType: "regulatory_database", extra: { eventType: "regulatory_approval" } }), "regulatory_approval");
for (const title of ["Implant maker appoints CEO", "Device group announces dividend", "Blood-based cancer test", "Consumer cosmetics"]) {
  assert.equal(prefilter({ title, sourceType: "company_source" }).verdict, "BLOCK", title);
}
const financing = { title: "Elucid upsizes Series D funding round to $80M", sourceType: "industry_media" as const };
const agency = "Food and Drug Administration";
assert.equal(prefilter({ ...financing, summary: `The company secured additional investment after the ${agency} cleared its coronary software platform, FFR-IQ.` }).verdict, "PASS");
assert.equal(prefilter({ ...financing, summary: `The ${agency} approved a new drug.` }).verdict, "BLOCK");
assert.equal(prefilter({ ...financing, summary: "The Food & Drug Administration reviewed an antibody." }).verdict, "BLOCK");
for (const [text, region] of [
  ["中国企业的眼科植入物获美国 FDA 许可", "美国"], ["Chinese device gets CE mark", "欧洲"],
  ["Device startup earns 510(k) clearance", "美国"], ["Device launch in Japan", "日本"],
  ["基金投资中国口腔手术机器人公司", "中国"], ["California-based company reports new product", "未知"]
]) assert.equal(inferRegion(text), region);

for (const [specialty, examples, held] of [
  ["眼科", ["Faricimab for uveitis", "Consensus on angiography reporting", "Fundus imaging for glaucoma detection", "Traumatic injury managed with intraocular lens implantation Case Reports"], true],
  ["眼科", ["Preoperative OCT for surgical planning", "MIGS drainage implant", "Postoperative evaluation of IOLs"], false],
  ["口腔", ["Power toothbrush", "Denture type", "Fluoride varnish", "AI for crown design"], true],
  ["口腔", ["Dental implant placement", "3D-printed surgical guide", "口腔手术机器人"], false],
  ["整形", ["美容护肤品", "Readability of online information on breast implant illness"], true],
  ["整形", ["Laser resurfacing", "Breast reconstruction after mastectomy"], false],
  ["神经外科", ["Stroke rehabilitation", "Exoskeletal-assisted walking"], true],
  ["神经外科", ["Brain-computer interface for stroke rehabilitation"], false],
  ["骨科与脊柱", ["Neonatal jaundice phototherapy"], true],
  ["心血管与结构性心脏病", ["CPET risk score", "Delirium nursing care"], true]
] as const) {
  const topic = Object.values(config.calendar.weekdays).find(id => config.taxonomy.topics[id].includes(specialty))!;
  const rules = [config.taxonomy.topicQuality?.[topic], config.taxonomy.specialtyQuality?.[specialty]];
  for (const text of examples) {
    assert.equal(rules.some(rule => rule && new RegExp(rule.holdWhen, "i").test(text) && !new RegExp(rule.unless, "i").test(text)), held, text);
  }
}
console.log("事件路径、目标市场、主术式归属和专科相关性检查通过");

const archive = process.argv.indexOf("--archive");
if (archive >= 0) {
  const root = process.argv[archive + 1];
  if (root && !root.startsWith("--")) process.chdir(root);
  await access("data/raw");
  await access("data/judged");
  const names = ["眼科", "口腔", "整形"];
  const totals = names.map(() => new Set<string>());
  const coverage = names.map(() => 0);
  const seen = new Set<string>();
  console.log("A 眼科，B 增加口腔，C 再增加整形。按同周判断全流程回放，排除其他专科要闻。各组数字按眼、口、整顺序列出。");
  for (const offset of [-21, -14, -7, 0]) {
    const week = addDays("2026-12-14", offset);
    const friday = addDays(week, 4);
    const variants: number[] = [];
    let previous = new Set<string>();
    for (const count of [1, 2, 3]) {
      // 仅在内存里关闭未加入的子专科，评分、阈值、要闻窗口和去重逻辑保持一致。
      const variant = structuredClone(config);
      for (const name of names.slice(count)) variant.taxonomy.specialtyQuality![name] = { holdWhen: ".", unless: "(?!)", reason: "本对照组不含该专科" };
      const { editions, candidates } = await buildEditions({ week, config: variant, source: "live", replay: true });
      const issue = editions.find(edition => edition.issueDate === friday)!;
      const rows = editions.flatMap(edition => edition.items.map(item => ({ ...item, date: edition.issueDate })))
        .filter(item => names.includes(item.specialties[0]));
      const onFriday = rows.filter(row => row.date === friday);
      const keys = new Set(onFriday.map(row => row.eventId));
      for (const id of previous) assert(keys.has(id), "扩科后丢失事件 " + id);
      previous = keys;
      variants.push(keys.size);
      if (count < 3) continue;
      const inputs = names.map(name => candidates.filter(c => c.structure.specialties[0] === name && inRange(c.publishedAt, issue.windowStart, issue.windowEnd)));
      const selected = names.map(name => onFriday.filter(row => row.specialties[0] === name));
      const earlier = names.map(name => rows.filter(row => row.specialties[0] === name && row.date < friday).length);
      for (const [i, group] of selected.entries()) {
        if (group.length) coverage[i]++;
        for (const item of group) totals[i].add(item.eventId);
      }
      for (const item of rows) {
        const key = item.eventId + "|" + item.eventVersion;
        assert(!seen.has(key), "跨期重复事件 " + key);
        seen.add(key);
        if (process.argv.includes("--list")) console.log(item.date, item.specialties[0], item.title, item.url);
      }
      console.log(friday, "判断记录", inputs.map(group => group.length), "其中重建", inputs.map(group => group.filter(c => c.raw?.extra?.reconstruction).length),
        "周五 A/B/C", variants, "分科", selected.map(group => group.length), "周一至周四另报", earlier);
    }
  }
  console.log("周五独立事件", totals.map(set => set.size), "有贡献的周数", coverage, "未发现扩科挤出或同版重复。缺少判断或仅事后重建时，零条不代表该周无事件。");
}
