// node scripts/check-probes.ts。模拟 HTTP，验证候选源采集、时间边界与失败披露，不写归档。
import assert from "node:assert/strict";
import { collectSource } from "../src/collect/index.ts";
import type { CollectContext } from "../src/collect/common.ts";
import { loadConfig } from "../src/lib/config.ts";
import { issueWindow } from "../src/lib/time.ts";

const config = await loadConfig();
const { start, end } = issueWindow("2026-12-18");
async function collect(id: string, ...responses: Array<number | string>) {
  const source = config.sources.find(src => src.id === id);
  assert(source);
  const requests: URL[] = [];
  const ctx: CollectContext = {
    runId: "test", collectionDate: "2026-12-19", now: new Date("2026-12-19T00:00:00Z"),
    mode: "backfill", from: start, to: end, calendar: config.calendar, sources: config.sources,
    snapshotRoot: "", snapshotter: async () => "test",
    fetchImpl: async url => {
      requests.push(new URL(String(url)));
      const next = responses.shift() ?? 451;
      return typeof next === "number" ? new Response("", { status: next }) : new Response(next);
    }
  };
  return { ...await collectSource(source, ctx, config.queries), requests };
}

for (const id of ["eyeworld", "aao-news", "fda-recall"]) {
  const { health, requests } = await collect(id, 403);
  assert.equal(health.status, "blocked");
  assert.deepEqual(health.httpStatuses, [403]);
  assert.equal(health.pagination.complete, false);
  assert.equal(requests.length, 1);
}

const feed = (...days: number[]) => "<rss><channel>" + days.map(d =>
  `<item><title>Implant ${d}</title><link>https://example.org/${d}</link><pubDate>2026-12-${d}T00:00:00Z</pubDate></item>`
).join("") + "</channel></rss>";
const dental = await collect("dental-tribune", feed(18, 17), feed(17, 11, 10));
assert.equal(dental.requests[1].searchParams.get("paged"), "2");
assert.deepEqual(dental.items.map(item => item.title), ["Implant 17", "Implant 11"]);
assert.equal(dental.items[1].extra?.specialty, "口腔");
assert.equal(dental.items[1].publishedAt, start);
assert.equal(dental.items[1].firstSeenAt, "2026-12-19T00:00:00.000Z");
assert((await collect("eyeworld", feed(17), feed(17))).health.pagination.truncated);

const gov = await collect("mhra-news",
  '<feed><entry><title>Surgery</title><updated>2026-12-17</updated><link rel="self" href="https://www.gov.uk/feed"/><link rel="alternate" href="https://www.gov.uk/news/surgery"/></entry></feed>',
  '{"datePublished": "2026-12-14T01:02:03Z"}');
assert.equal(gov.items[0].publishedAt, "2026-12-14T01:02:03.000Z");
assert.equal(gov.items[0].dateSource, "detail");

// 周报只发现线索。截稿前的索引与原文必须同时可见，正文只取原刊指定区域。
const pr = "https://www.prnewswire.com/news-releases/";
const korean = "https://en.sedaily.com/market/2026/12/11/stake-purchase";
const digest = (day: number, ...links: string[]) =>
  `<item><title>Weekly digest</title><link>https://synergenmedtech.com/week-${day}/</link>
  <pubDate>2026-12-${day}T00:00:00Z</pubDate><content:encoded><![CDATA[${links.map(link =>
    `<a href="${link}">lead only</a>`).join("")}]]></content:encoded></item>`;
const index = (...items: string[]) => `<rss><channel>${items.join("")}${digest(10)}</channel></rss>`;
const article = (date: string, content = '<section class="release-body container">Original news</section>') =>
  `<meta property="og:title" content="Original title"><meta property="article:published_time" content="${date}">
   <article>${content}<aside>Unrelated video</aside></article>`;
for (const id of ["medtech-prnewswire", "medtech-sedaily"]) {
  assert.equal(config.sources.find(s => s.id === id)?.status, "probe");
}
const discovered = await collect("medtech-prnewswire", index(
  digest(18, pr + "too-late-1.html"),
  digest(17, pr + "deal-2.html"),
  digest(16, "https://www.prnewswire.com.evil.example/news-releases/ignore-1.html", korean,
    pr + "deal-2.html", pr + "older-3.html", pr + "late-4.html")
), article(start), article("2026-12-10T23:59:59Z"), article(end));
assert.equal(discovered.requests.length, 4);
assert.equal(discovered.items.length, 1);
assert.equal(discovered.items[0].title, "Original title");
assert.equal(discovered.items[0].body, "Original news");
assert.equal(discovered.items[0].publishedAt, start);
assert.equal(discovered.items[0].extra?.indexAt, "2026-12-16T00:00:00.000Z");
assert.equal(discovered.items[0].url, pr + "deal-2.html");
const repeated = await collect("medtech-prnewswire",
  `<rss><channel>${digest(17, pr + "deal-2.html")}</channel></rss>`,
  article(start), index(digest(14, pr + "deal-2.html")));
assert.equal(repeated.requests.length, 3);
assert.equal(repeated.items.length, 1);
assert.equal(repeated.items[0].extra?.indexAt, "2026-12-14T00:00:00.000Z");
const seoul = index(digest(15, korean));
const local = await collect("medtech-sedaily", seoul,
  article("2026-12-11T17:46:22+09:00", '<div class="prose article-content"><p>Korean report</p></div>'));
assert.equal(local.items[0].publishedAt, "2026-12-11T08:46:22.000Z");
assert.equal(local.items[0].body, "Korean report");
assert.equal((await collect("medtech-sedaily", seoul, article(start))).health.status, "error");
assert.equal((await collect("medtech-sedaily", seoul, "<article>no date</article>")).health.status, "error");
const blocked = await collect("medtech-prnewswire", index(digest(15, pr + "one-1.html", pr + "two-2.html")), 403);
assert.equal(blocked.health.status, "blocked");
assert.equal(blocked.requests.length, 2);
const limit = config.sources.find(s => s.id === "medtech-prnewswire")?.config.maxItemsPerRun;
assert(limit);
const limited = await collect("medtech-prnewswire",
  index(digest(15, ...Array.from({ length: limit + 1 }, (_, i) => pr + `candidate-${i}.html`))),
  ...Array<string>(limit).fill(article(start)));
assert.equal(limited.requests.length, limit + 1); // 一页索引，最多 limit 个原文请求。
assert.equal(limited.items.length, limit);
assert.equal(limited.health.pagination.complete, false);
assert.equal(limited.health.pagination.truncated, true);

const aao = await collect("aao-news", " ".repeat(500) + [18, 17, 10].map(d =>
  `<a href="/newsroom/news-releases/detail/${d}">Story ${d}</a><span itemprop="datePublished">DEC ${d}, 2026</span><div class="description">Summary ${d}</div>`
).join(""));
assert.deepEqual(aao.items.map(item => item.summary), ["Summary 17"]);
assert.equal(aao.items[0].publishedAt, "2026-12-17T00:00:00.000Z");
assert.equal(aao.requests.length, 1);

function devicePage(skip: number, row: object, updated = "2026-12-18") {
  return JSON.stringify({ meta: { last_updated: updated, results: { total: 2, skip } }, results: [row] });
}
const recall = await collect("fda-recall", devicePage(0, {
  cfres_id: "2123", recalling_firm: "Test", product_description: "Implant", event_date_posted: "2026-12-11",
  event_date_initiated: "2026-10-01", res_event_number: "111"
}), devicePage(1, { event_date_posted: "2026-12-10" }));
assert.equal(recall.requests[1].searchParams.get("skip"), "1");
assert.equal(recall.items.length, 1);
assert.equal(recall.items[0].publishedAt, start);
assert.equal(recall.items[0].extra?.initiatedDate, "2026-10-01");
assert.equal(recall.items[0].extra?.recallEvent, "111");
assert.equal(recall.items[0].extra?.eventType, "recall_safety");
const decision = { decision_date: "2026-12-15", applicant: "Test", device_name: "Implant", k_number: "K000123" };
const fda = await collect("fda-510k", devicePage(0, { ...decision, decision_description: "Substantially Equivalent" }),
  devicePage(1, { ...decision, k_number: "K000124", decision_description: "Not Substantially Equivalent" }));
assert.equal(fda.items[0].extra?.eventType, "regulatory_approval");
assert.equal(fda.items[1].extra?.eventType, undefined);
assert((await collect("fda-510k", devicePage(0, { decision_date: "2026-12-04" }, "2026-12-07"))).health.pagination.truncated);
assert.equal((await collect("fda-510k", devicePage(0, { decision_date: "2026-02-30" }))).health.status, "error");
console.log("候选源离线回归通过，覆盖封锁、分页、商业索引与原文的双时间窗口、请求上限和监管事件字段。");
