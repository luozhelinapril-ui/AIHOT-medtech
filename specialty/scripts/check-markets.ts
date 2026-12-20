// node scripts/check-markets.ts [--archive]。只读取已冻结的回放和原文，不联网、不写数据。
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { readJsonlTree } from "../src/lib/fsx.ts";
import type { EditionItem, Item } from "../src/lib/types.ts";
import { inferMarket } from "../src/judge/markets.ts";
import type { MarketInput } from "../src/judge/markets.ts";
import { inferRegion } from "../src/judge/specialties.ts";

const regions = new Set(JSON.parse(await readFile("config/taxonomy.json", "utf8")).regions);
function check(eventType: string, title: string, rest: Partial<MarketInput>, region: string, countries?: string[], basis?: string) {
  const result = inferMarket({ sourceId: "sample", eventType, title, ...rest });
  assert(regions.has(result.region));
  assert.equal(result.region, region, title);
  assert.deepEqual(result.countries, countries, title);
  if (basis) assert.equal(result.basis, basis, title);
  assert.equal(!!result.evidence, region !== "未知", title);
}

check("trial_start", "Trial in Japan", { sourceId: "ctgov", extra: { countries: ["US", "United States", "Canada"] } },
  "其他", ["United States", "Canada"], "登记地点");
check("trial_result", "Device outcomes", { countries: ["France", "Switzerland", "France"] },
  "欧洲", ["France", "Switzerland"], "登记地点");
check("trial_start", "Clinical study", { sourceId: "ctgov", countries: [], summary: "Lead sponsor: Beijing University Hospital, China" }, "未知");
check("research", "FDA-approved device assessed in a cohort", {
  sourceId: "pubmed", countries: ["China"], extra: { countries: ["China"], affiliations: ["China"], journal: "British Medical Journal" },
  summary: "Presented at the annual congress in Japan. Author affiliation: Boston, United States."
}, "未知");
check("trial_result", "Study results", { body: "A US-based company announced results. Patients were enrolled at 12 sites in Germany and France." },
  "欧洲", ["Germany", "France"], "研究地点");
check("research", "Pooled analysis", { summary: "Two cohorts (USA; n=15) and (Australia; n=15) were pooled." },
  "其他", ["United States", "Australia"], "研究地点");
check("research", "Single-center study", { summary: "Outcomes were measured with the Western Ontario and McMaster Universities index." }, "未知");
check("research", "Survey of surgeons", { summary: "Most respondents practiced in the United States." }, "美国", ["United States"], "调查对象");
check("regulatory_approval", "中国企业的设备获美国 FDA 许可", {}, "美国", ["United States"], "监管市场");
check("regulatory_approval", "Chinese implant gets CE mark", {}, "欧洲", undefined, "监管市场");
check("regulatory_approval", "Device wins FDA and Health Canada clearance", {}, "其他", ["United States", "Canada"], "监管市场");
check("regulatory_approval", "Device gains approval in Japan after FDA clearance", {}, "日本", ["Japan"], "监管市场");
check("product_launch", "Japan-based innovator launches implant in the US and Canada", {}, "其他", ["United States", "Canada"], "商业化市场");
check("product_launch", "Company introduces new device", { body: "Based in the US. Related articles: Device received FDA clearance to market a catheter." }, "未知");
check("product_launch", "Company launches Flexi System", { body: "Competitor received FDA clearance to market the Delta System." }, "未知");
check("product_launch", "Company launches Flexi System", { body: "Company previously received FDA clearance to market the Flexi System." }, "未知");
check("product_launch", "Device launch", { summary: "No plans to launch in the US." }, "未知");
check("commercial_milestone", "Hospital group purchases robots", { body: "The Australian group will deploy the systems across its eight hospitals in the state of Pennsylvania." },
  "美国", ["United States"], "商业化市场");
check("commercial_milestone", "Systems installed at multiple hospitals", { body: "A Pennsylvania-based company is active in the US market." }, "未知");
check("financing", "美国基金投资中国口腔手术机器人公司", {}, "中国", ["China"], "交易标的");
check("financing", "Investor invests in Delta", { body: "US-based Investor will invest. Singapore-based Delta has no plans to launch in Japan." },
  "其他", ["Singapore"], "交易标的");
check("financing", "Fund invests in Delta", { body: "US-based Fund has a prior distribution deal in Japan. Delta previously won FDA clearance." }, "未知");
check("financing", "Company raises $30m for US commercialisation", {}, "美国", ["United States"], "商业化市场");
check("m_and_a", "Buyer acquires Target Medical", { body: "UK-based Target Medical designs implants. The US-based Buyer has a sales team in Spain." },
  "欧洲", ["United Kingdom"], "交易标的");
check("m_and_a", "Buyer acquires Target Medical", { body: "US-based Buyer acquired the company. Buyer has a prior US distribution agreement." }, "未知");
// 试采 6918777b95bdfcb7。标题同时有母公司和收购方，UK 只有修饰被收购方时才作为归属证据。
const acquisition = "Vital Medtech welcomes CJ Medical to the group following acquisition by Fannin UK, a Vital Medtech company";
check("m_and_a", acquisition, { body: "Vital Medtech, a European medical technology group, is delighted to welcome CJ Medical, a UK-based specialist provider of medical devices." },
  "欧洲", ["United Kingdom"], "交易标的");
check("m_and_a", acquisition, { body: "Fannin UK, a UK-based company, acquired CJ Medical. The deal will expand Vital Medtech's US market." }, "未知");
check("m_and_a", "Buyer acquires Target Medical for US launch", { summary: "Target Medical, a Singapore-based specialist." },
  "其他", ["Singapore"], "交易标的");
check("partnership", "Group to distribute implants in EMEA", {}, "其他", undefined, "商业化市场");
assert.equal(inferRegion("Device launch in Japan"), "日本");
assert.equal(inferRegion("Study", ["United States", "Japan"]), "其他");
console.log("地区规则通过，区分登记、研究、监管、商业化、交易标的及无关地名。");

if (process.argv.includes("--archive")) {
  const root = "data/snapshots/pilot-v2.2-20261214/data";
  const baseline = "daily-feed/replay/fdfaa462a91594c9";
  const raw = new Map<string, Item>((await readJsonlTree(root + "/raw")).records.map(r => [r.id, r]));
  const bodies = new Map<string, string>();
  const sites = new Map<string, string[]>();
  for (const r of (await readJsonlTree(root + "/enriched")).records) {
    if (r.status === "ok" && r.body) bodies.set(r.itemId, r.body);
    if (Array.isArray(r.countries)) sites.set(r.itemId, r.countries);
  }
  const events = new Map<string, EditionItem>();
  for (const file of (await readdir(baseline)).filter(name => /^2026-.*\.json$/.test(name)).sort()) {
    for (const item of JSON.parse(await readFile(baseline + "/" + file, "utf8")).items) events.set(item.eventId, item);
  }

  // 旧版 76 次刊出，按事件取最后进展共 75 个。逐条核验新增归属，禁止悄悄改写其它事件。
  const expected = new Map<string, string[]>([
    ["6f71677636900cd1", ["研究地点", "United States"]], ["29bae761a576f03b", ["监管市场", "United States"]],
    ["2a85b731c9dfc60e", ["交易标的", "United States"]], ["6160dac416929993", ["研究地点", "United States", "Australia"]],
    ["0fbfc63f1afc54f6", ["研究地点", "Switzerland"]], ["44c6f2a53e10c24e", ["交易标的", "Singapore"]],
    ["8ddfa0175f4f353f", ["研究地点", "Germany"]], ["45ba786b05a16603", ["研究地点", "Spain"]],
    ["02cfeb35791f7f6f", ["研究地点", "Saudi Arabia"]], ["b1e37e896c50e4e3", ["研究地点", "India"]]
  ]);
  let before = 0, after = 0;
  for (const item of events.values()) {
    const r = raw.get(item.itemId);
    assert(r && item.eventType);
    const body = r.body ?? bodies.get(r.id);
    const result = inferMarket({ ...r, body, countries: sites.get(r.id), eventType: item.eventType });
    assert(regions.has(result.region));
    if (item.region === "未知") before++;
    if (result.region === "未知") after++;
    const change = expected.get(r.id);
    if (!change) {
      assert.equal(result.region, item.region, r.title);
      continue;
    }
    assert.equal(item.region, "未知");
    assert.deepEqual([result.basis, ...result.countries ?? []], change, r.title);
    const text = [r.title, r.summary, body].join(" ").replace(/\s+/g, " ");
    assert(result.evidence?.split(" / ").every(part => text.includes(part)), r.title);
    console.log(r.id, result.basis, result.countries?.join("、"), result.evidence);
    expected.delete(r.id);
  }
  assert.equal(expected.size, 0);
  assert.deepEqual([events.size, before, after], [75, 41, 31]);
  console.log("冻结回放共", events.size, "个事件，未知", before, "→", after, "，原有明确地区均保持。");
  // 另测原候选池的医院采购，不计入已刊出基线。
  const purchase = raw.get("caffee7c7d944974");
  assert(purchase);
  check("commercial_milestone", purchase.title, { ...purchase, body: bodies.get(purchase.id) }, "美国", ["United States"], "商业化市场");
}
