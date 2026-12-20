// 没有 RSS 的新闻列表页（v0.1 只有 Med Device Online，状态 probe）。
// 不做通用 CSS 选择器：按配置的链接规则（linkPattern 正则）从列表页取文章链接，
// 再读少量详情页的 meta 标签取发布时间（每轮最多 detailMaxFetches 篇，只读新链接）。
import { fetchText } from "../lib/http.ts";
import { readPublicationDate } from "../lib/dates.ts";
import { decodeEntities, stripTags, truncate } from "../lib/text.ts";
import { absoluteUrl, normalizeUrl } from "../lib/url.ts";
import type { Candidate, Collector } from "./types.ts";

export function extractLinks(html: string, baseUrl: string, linkPattern: RegExp): Array<{ url: string; title: string }> {
  const byUrl = new Map<string, string>();
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = absoluteUrl(decodeEntities(m[1]!), baseUrl);
    if (!url || !linkPattern.test(url)) continue;
    const title = stripTags(m[2]!).replace(/\n/g, " ");
    if (title.length < 12) continue;            // “Read more”之类的按钮文字
    if ((byUrl.get(url)?.length ?? 0) < title.length) byUrl.set(url, title);
  }
  return [...byUrl].map(([url, title]) => ({ url, title }));
}

/** 详情页的发布时间与摘要：article:published_time、JSON-LD datePublished、<time datetime>、description。 */
export function readDetail(html: string): { published: string | null; description: string | null; title: string | null } {
  const meta = (prop: string) =>
    new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${prop}["'][^>]*content=["']([^"']+)["']`, "i").exec(html)?.[1] ??
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name|itemprop)=["']${prop}["']`, "i").exec(html)?.[1] ?? null;
  const published = meta("article:published_time") ?? meta("datePublished") ?? meta("date") ??
    /"datePublished"\s*:\s*"([^"]+)"/.exec(html)?.[1] ?? /<time[^>]+datetime=["']([^"']+)["']/i.exec(html)?.[1] ?? null;
  const description = meta("og:description") ?? meta("description");
  const title = meta("og:title") ?? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? null;
  return { published, description: description ? decodeEntities(description) : null, title: title ? stripTags(title).replace(/\n/g, " ") : null };
}

export const collectWebList: Collector = async (source, ctx) => {
  const { url, linkPattern, detailMaxFetches = 10 } = source.config;
  if (!linkPattern) {
    return { candidates: [], errors: ["尚未配置列表页解析规则（linkPattern），处于 probe 状态"], fetched: 0 };
  }
  const { text, finalUrl } = await fetchText(url, { accept: "text/html" });
  const links = extractLinks(text, finalUrl, new RegExp(linkPattern, "i"));
  const errors: string[] = [];
  if (links.length === 0) errors.push("列表页没有匹配到文章链接（页面结构可能变了）");
  const candidates: Candidate[] = [];
  let fetchedDetails = 0;
  for (const link of links) {
    let published: string | null = null;
    let description: string | null = null;
    const canonical = normalizeUrl(link.url) ?? link.url;
    if (!ctx.isKnown(canonical) && fetchedDetails < detailMaxFetches) {
      fetchedDetails++;
      try {
        ({ published, description } = readDetail((await fetchText(link.url, { accept: "text/html", retries: 1 })).text));
      } catch (err) {
        errors.push(`详情页 ${link.url}：${(err as Error).message}`);
      }
    }
    const { publishedAt, dateOnly } = readPublicationDate(published, "+00:00");
    candidates.push({ url: link.url, title: link.title, summary: description ? truncate(description, 1500) : undefined, publishedAt, dateOnly, ids: {} });
  }
  return { candidates, errors, fetched: links.length };
};
