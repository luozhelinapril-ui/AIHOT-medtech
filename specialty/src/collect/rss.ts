// RSS / Atom 采集。正式运行保留当前 feed，隔离回填只取目标时段。
import { XMLParser } from "fast-xml-parser";
import type { SourceConfig, SourceHealth } from "../lib/types.ts";
import { fetchText } from "../lib/http.ts";
import { absoluteUrl, anchors, extractFirst, metaContent, metaPublishedAt, plainText } from "../lib/html.ts";
import { blockedHealth, makeItem, noteFetch, saveSnapshot, type CollectContext, type RawItem, type SourceResult } from "./common.ts";

const parser = new XMLParser({ ignoreAttributes: false, textNodeName: "#text", trimValues: true });
const arr = (value: unknown): any[] => (value == null ? [] : Array.isArray(value) ? value : [value]);
const str = (value: unknown): string => {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (value && typeof value === "object") return String((value as Record<string, unknown>)["#text"] ?? "");
  return "";
};

function parseFeed(body: string, baseUrl: string) {
  const xml = parser.parse(body);
  return arr(xml.rss?.channel?.item ?? xml.feed?.entry ?? xml["rdf:RDF"]?.item).map(entry => {
    const links = arr(entry.link);
    const anchor = links.find(link => link?.["@_rel"] === "alternate") ?? links[0];
    const link = str(anchor?.["@_href"] ?? anchor?.href ?? anchor);
    const url = link ? absoluteUrl(link, baseUrl) ?? "" : "";
    const title = plainText(str(entry.title));
    const summary = plainText(str(entry.description ?? entry.summary ?? entry["content:encoded"] ?? entry.content));
    const date = str(entry.pubDate ?? entry.published ?? entry.updated ?? entry["dc:date"] ?? entry.date);
    const content = str(entry["content:encoded"] ?? entry.content ?? entry.description);
    return { url, link, title, summary, content, timestamp: Date.parse(date) };
  }).filter(item => item.title && /^https?:\/\//i.test(item.url));
}

// 同时配置 feedUrls 与 listUrls 时，RSS 只负责发现链接，listUrls 限定可访问的原文栏目。
// 按索引时间从早到晚去重，同时核验原文发布时间，避免把截稿后才发现的消息带入回填。
function linkedEntries(entries: ReturnType<typeof parseFeed>, sections: string[], from: number, to: number) {
  const allowed = sections.map(section => new URL(section));
  return entries.filter(entry => entry.timestamp >= from && entry.timestamp < to)
    .sort((a, b) => a.timestamp - b.timestamp)
    .flatMap(entry => anchors(entry.content).flatMap(({ href }) => {
      if (!URL.canParse(href)) return [];
      const url = new URL(href);
      if (url.protocol !== "https:" || url.username || url.password ||
        !allowed.some(section => url.origin === section.origin && url.pathname.startsWith(section.pathname))) return [];
      return [{ ...entry, link: url.href, url: url.href, indexUrl: entry.url }];
    }));
}

export async function collectRss(source: SourceConfig, ctx: CollectContext, health: SourceHealth): Promise<SourceResult> {
  const items: RawItem[] = [];
  const { feedUrls = [], listUrls, pagination, itemUrlPattern, detailDatePatterns, maxItemsPerRun, summaryPattern } = source.config;
  if (!feedUrls.length) throw Error(`${source.id}: 缺少 feedUrls`);
  if (listUrls?.length && (!itemUrlPattern || !summaryPattern || !maxItemsPerRun)) {
    throw Error(`${source.id}: 索引采集需要原文路径、正文范围与请求上限`);
  }
  const pattern = itemUrlPattern ? new RegExp(itemUrlPattern, "i") : undefined;
  const from = Date.parse(ctx.from);
  const to = Date.parse(ctx.to);
  const backfill = ctx.mode === "backfill";
  for (const feed of feedUrls) {
    const seen = new Set<string>();
    const seenIndexes = new Set<string>();
    const maxPages = backfill && pagination ? pagination.maxPages : 1;
    for (let index = 0; index < maxPages; index++) {
      const page = new URL(feed);
      if (pagination && index) page.searchParams.set(pagination.param, String(pagination.startAt + index * (pagination.step ?? 1)));
      let currentUrl = page.toString();
      try {
        const result = await fetchText(currentUrl, {
          timeoutMs: 20_000,
          retries: 1,
          fetcher: ctx.fetchImpl,
          validate: body => /<(rss|feed|rdf:RDF)\b/i.test(body)
        });
        noteFetch(health, result, await saveSnapshot(ctx, source.id, "xml", result.body));
        health.pagination.pages++;
        const entries = parseFeed(result.body, result.url);
        if (!entries.length) throw Error(`${currentUrl}: RSS 无有效标题或文章链接`);
        const previousCount = seenIndexes.size;
        for (const entry of entries) seenIndexes.add(entry.url);
        const earliest = Math.min(...entries.map(entry => entry.timestamp).filter(Number.isFinite));
        const candidates = listUrls?.length ? linkedEntries(entries, listUrls, from, to) : entries;
        for (const entry of candidates) {
          if (seen.has(entry.url)) {
            // 翻到较老的索引页时，可能发现同一篇原文更早出现过。只更新本次内存结果。
            if ("indexUrl" in entry) {
              const first = items.find(item => item.url === entry.url);
              if (first?.extra && entry.timestamp < Date.parse(String(first.extra.indexAt))) {
                first.extra.indexAt = new Date(entry.timestamp).toISOString();
                first.extra.indexUrl = entry.indexUrl;
              }
            }
            continue;
          }
          if (feed.includes("healio") && !entry.url.includes("/news/orthopedics/")) continue;
          if (pattern && !pattern.test(entry.url)) continue;
          if (listUrls?.length && maxItemsPerRun && seen.size >= maxItemsPerRun) {
            health.pagination.truncated = true;
            health.pagination.reason = `达到原文请求上限 maxItemsPerRun=${maxItemsPerRun}`;
            break;
          }
          seen.add(entry.url);
          let timestamp = entry.timestamp;
          let title = entry.title;
          let summary = entry.summary;
          let body: string | undefined;
          let discovery: Record<string, unknown> | undefined;
          if ("indexUrl" in entry) {
            currentUrl = entry.url;
            const detail = await fetchText(entry.url, {
              fetcher: (url, options) => (ctx.fetchImpl ?? fetch)(url, { ...options, redirect: "manual" }),
              retries: 0
            });
            noteFetch(health, detail, await saveSnapshot(ctx, source.id, "html", detail.body));
            timestamp = Date.parse(metaPublishedAt(detail.body) ?? "");
            if (!Number.isFinite(timestamp)) throw Error(`${entry.url}: 原文缺少首发时间`);
            if (timestamp < from || timestamp >= to) continue;
            title = metaContent(detail.body, "og:title") ?? "";
            summary = metaContent(detail.body, "og:description") ?? "";
            // 只取原文段落，避免把动态推荐、关联稿和侧栏视频带进回填。
            body = extractFirst(detail.body, [summaryPattern!]);
            if (!title || !body) throw Error(`${entry.url}: 原文缺少标题或正文`);
            discovery = { indexUrl: entry.indexUrl, indexAt: new Date(entry.timestamp).toISOString() };
          }
          // MHRA Atom 给出更新时间；从同域新闻稿核对首次发布，不能用更新日期替代。
          else if (detailDatePatterns?.length) {
            if (backfill && timestamp < from) continue;
            if (new URL(entry.url).origin !== page.origin) throw Error("详情地址与新闻订阅域名不一致");
            currentUrl = entry.url;
            const detail = await fetchText(entry.url, { fetcher: ctx.fetchImpl, retries: 1 });
            noteFetch(health, detail, await saveSnapshot(ctx, source.id, "html", detail.body));
            timestamp = Date.parse(extractFirst(detail.body, detailDatePatterns) ?? "");
            if (!Number.isFinite(timestamp)) throw Error(`${entry.url}: 详情无有效发布日期`);
          }
          if (backfill && Number.isFinite(timestamp) && (timestamp < from || timestamp >= to)) continue;
          const publishedAt = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
          items.push(makeItem({
            source,
            url: entry.url,
            // Stryker 的历史 PDF 使用站内相对路径作为稳定 ID 的输入。
            externalId: entry.link.startsWith("/") ? entry.link : undefined,
            title,
            summary: summary.slice(0, 1500),
            body,
            publishedAt,
            datePrecision: publishedAt ? "datetime" : "unknown",
            dateSource: publishedAt ? (discovery || detailDatePatterns?.length ? "detail" : "feed") : "unknown",
            extra: { feed, retention: maxPages > 1 ? "rss-paginated" : "rss-single-page", ...discovery },
            collectedAt: ctx.now.toISOString()
          }));
          health.parsed++;
          if (publishedAt) {
            health.validDates++;
            if (!health.earliest || publishedAt < health.earliest) health.earliest = publishedAt;
            if (!health.latest || publishedAt > health.latest) health.latest = publishedAt;
          }
        }
        if ((listUrls?.length && health.pagination.truncated) || !backfill || earliest <= from) break;
        if (index + 1 === maxPages || seenIndexes.size === previousCount) {
          health.pagination.truncated = true;
          health.pagination.reason = `${feed}: 订阅页未覆盖回填起点 ${ctx.from}`;
          break;
        }
      } catch (error) {
        blockedHealth(health, error, [currentUrl]);
        if (health.status === "blocked") return { items, health };
        break;
      }
    }
  }
  health.pagination.complete = !health.pagination.truncated && health.status === "ok";
  if (!backfill) health.pagination.reason = "RSS 单页；保留期由 feed 决定";
  return { items, health };
}
