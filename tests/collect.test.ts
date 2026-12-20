import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseFeed } from "../src/collect/rss.ts";
import { parseEfetch } from "../src/collect/pubmed.ts";
import { classifySponsor, diffStudies } from "../src/collect/ctgov.ts";
import { extractLinks, readDetail } from "../src/collect/web-list.ts";
import { dedupeKeys, freshnessOf, toItem } from "../src/collect/index.ts";
import type { SourceConfig } from "../src/lib/types.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("RSS 2.0：标题实体、CDATA 摘要、带时区的日期、去掉跟踪参数前的原链接", () => {
  const items = parseFeed(fixture("wordpress.rss.xml"), "https://www.medicaldevice-network.com/feed/");
  assert.equal(items.length, 2);
  assert.equal(items[0]!.title, "FDA grants 510(k) clearance for Elevation Spine’s Saber-C AVIA device");
  assert.equal(items[0]!.publishedAt, "2026-10-23T09:38:26.000Z");
  assert.equal(items[0]!.dateOnly, false);
  assert.equal(items[0]!.summary, "The device is a cervical interbody fusion system & more.");
  assert.match(items[0]!.body!, /single-level use/);
  assert.deepEqual(items[0]!.extra, { categories: ["Orthopaedic Devices"] });
  assert.equal(items[1]!.summary, "Escaped html summary");
});

test("RSS 1.0（Nature）：rdf:about 链接、只有日期、DOI 作为去重键", () => {
  const [item] = parseFeed(fixture("nature.rdf.xml"), "https://www.nature.com/subjects/surgery.rss");
  assert.equal(item!.url, "https://www.nature.com/articles/s41591-026-01234-5");
  assert.equal(item!.title, "Robot-assisted versus laparoscopic surgery: a randomized trial");
  assert.equal(item!.dateOnly, true);
  assert.equal(item!.publishedAt, "2026-10-25T00:00:00.000Z");
  assert.equal(item!.ids.doi, "10.1038/s41591-026-01234-5");
  assert.equal(item!.key, "doi:10.1038/s41591-026-01234-5");
});

test("Atom：相对链接按 feed 地址补全，时区换算", () => {
  const [item] = parseFeed(fixture("atom.xml"), "https://example.com/atom.xml");
  assert.equal(item!.url, "https://example.com/news/raise");
  assert.equal(item!.title, "Company & Co raises $50M");
  assert.equal(item!.publishedAt, "2026-10-24T19:00:00.000Z");
});

test("PubMed efetch：标题含斜体、分段摘要、DOI、入库日期", () => {
  const [a] = parseEfetch(fixture("pubmed-efetch.xml"));
  assert.equal(a!.ids.pmid, "42517495");
  assert.equal(a!.ids.doi, "10.1080/02688697.2026.1234567");
  assert.match(a!.title, /^Precision in motion: the first UK published experience with Stealth Autoguide robotic/);
  assert.equal(a!.summary, "BACKGROUND: Robotic guidance may improve accuracy.\nRESULTS: Diagnostic yield was 100% in 25 patients.");
  assert.equal(a!.publishedAt, "2026-10-24T00:00:00.000Z");
  assert.equal(a!.url, "https://pubmed.ncbi.nlm.nih.gov/42517495/");
  assert.equal((a!.extra as any).journal, "British journal of neurosurgery");
});

test("CT.gov 发起方规则：企业发起 / 企业参与 / 医院 / 像公司的交给模型", () => {
  assert.deepEqual(classifySponsor({ name: "Sonavex, Inc.", class: "INDUSTRY" }), { sponsorType: "企业发起", needsModel: false });
  assert.deepEqual(classifySponsor({ name: "Mayo Clinic", class: "OTHER" }, [{ name: "Intuitive Surgical", class: "INDUSTRY" }]), { sponsorType: "医院/学术发起·企业参与", needsModel: false });
  assert.deepEqual(classifySponsor({ name: "Some University Hospital", class: "OTHER" }), { sponsorType: "医院/学术发起", needsModel: false });
  assert.deepEqual(classifySponsor({ name: "Xuanwu Hospital, Beijing", class: "OTHER" }, [{ name: "Beijing Sinovation Medical Technology Co., Ltd.", class: "OTHER" }]), { sponsorType: "不明", needsModel: true });
  assert.deepEqual(classifySponsor({ name: "NHLBI", class: "NIH" }), { sponsorType: "政府/其他", needsModel: false });
});

test("CT.gov 状态比对：新注册、结果发布、状态变化；第一次见到的老试验只记基线", () => {
  const { studies } = JSON.parse(fixture("ctgov-studies.json"));
  const state = { NCT04000002: { overallStatus: "NOT_YET_RECRUITING", hasResults: false, lastUpdate: "2026-09-01" } };
  const { candidates, next } = diffStudies(studies, state, "2026-10-23");
  const keys = candidates.map((c) => c.key).sort();
  assert.deepEqual(keys, [
    "nct:NCT04000002:status:RECRUITING:2026-10-24",
    "nct:NCT05000001:results",
    "nct:NCT07891650:new",
    "nct:NCT07891741:new",
  ]);
  const change = candidates.find((c) => c.key!.startsWith("nct:NCT04000002"))!;
  assert.equal((change.extra as any).statusBefore, "NOT_YET_RECRUITING");
  assert.equal((change.extra as any).sponsorType, "医院/学术发起·企业参与");
  assert.equal(next.NCT04000003!.overallStatus, "TERMINATED"); // 基线已记下
  assert.match(candidates.find((c) => c.key === "nct:NCT07891741:new")!.body!, /FDA-regulated device: true/);
  // 第二次跑：同样的数据不再产生事件
  assert.equal(diffStudies(studies, next, "2026-10-23").candidates.length, 0);
});

test("列表页：按链接规则取文章，忽略按钮文字；详情页读 meta 发布时间", () => {
  const html = `<a href="/doc/fda-clears-robot-0001">FDA clears a new surgical robot for spine</a>
    <a href="/doc/fda-clears-robot-0001">Read more</a><a href="/about">About us and our company</a>`;
  assert.deepEqual(extractLinks(html, "https://www.meddeviceonline.com/", /\/doc\//), [
    { url: "https://www.meddeviceonline.com/doc/fda-clears-robot-0001", title: "FDA clears a new surgical robot for spine" },
  ]);
  const detail = readDetail(`<meta property="article:published_time" content="2026-10-24T10:00:00Z"><meta name="description" content="A &amp; B">`);
  assert.deepEqual(detail, { published: "2026-10-24T10:00:00Z", description: "A & B", title: null });
});

test("新鲜度与去重键", () => {
  const now = new Date("2026-10-25T00:00:00Z");
  // stale 只是统计标签（发现时已发布超过 48 小时）；进不进日报由 compose/scope.ts 决定
  assert.equal(freshnessOf("2026-10-24T00:00:00Z", false, now), "fresh");
  assert.equal(freshnessOf("2026-10-22T00:00:00Z", false, now), "stale");
  assert.equal(freshnessOf(null, false, now), "unknown_date");
  const source = { id: "mdn", name: "MDN", kind: "rss", sourceType: "industry_media", tier: "T2", status: "active", config: {} } as SourceConfig;
  const item = toItem({ url: "https://www.example.com/a/?utm_source=rss", title: "t", publishedAt: null, dateOnly: false, ids: { doi: "10.1/x" } }, source, now);
  assert.equal(item.canonicalUrl, "https://example.com/a");
  assert.deepEqual(dedupeKeys(item), [`id:${item.id}`, "url:https://example.com/a", "doi:10.1/x"]);
  const trial = { ...item, sourceType: "clinical_trial_registry" as const };
  assert.deepEqual(dedupeKeys(trial), [`id:${item.id}`]);
});
