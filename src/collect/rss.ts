// RSS 2.0 / RSS 1.0（RDF，如 Nature）/ Atom。媒体源整条 feed 全收，相关性交给模型预筛（D-006）。
import { fetchText } from "../lib/http.ts";
import { parseXml, descendants, kid, kids, kidText, textOf, type XmlNode } from "../lib/xml.ts";
import { readPublicationDate } from "../lib/dates.ts";
import { stripTags, truncate } from "../lib/text.ts";
import { absoluteUrl } from "../lib/url.ts";
import type { Candidate, Collector } from "./types.ts";

function entryLink(entry: XmlNode, base: string): string | null {
  // Atom：<link rel="alternate" href="..."/>；RSS：<link>url</link>；RDF：<item rdf:about="...">
  const atom = kids(entry, "link").find((l) => l.attrs.href && (!l.attrs.rel || l.attrs.rel === "alternate"));
  const raw = atom?.attrs.href || kidText(entry, "link") || entry.attrs["rdf:about"] ||
    (kid(entry, "guid")?.attrs.isPermaLink !== "false" ? kidText(entry, "guid") : "");
  return raw ? absoluteUrl(raw.trim(), base) : null;
}

function entryDoi(entry: XmlNode): string | undefined {
  const raw = kidText(entry, "prism:doi") || kidText(entry, "dc:identifier");
  const m = /10\.\d{4,9}\/[^\s"<>]+/.exec(raw);
  return m ? m[0].toLowerCase() : undefined;
}

export function parseFeed(xml: string, feedUrl: string): Candidate[] {
  const doc = parseXml(xml);
  const entries = descendants(doc, "item|entry");
  const out: Candidate[] = [];
  for (const entry of entries) {
    const url = entryLink(entry, feedUrl);
    const title = stripTags(kidText(entry, "title"));
    if (!url || !title) continue;
    const dateText = kidText(entry, "pubDate") || kidText(entry, "dc:date") || kidText(entry, "published") ||
      kidText(entry, "updated") || kidText(entry, "prism:publicationDate");
    const { publishedAt, dateOnly } = readPublicationDate(dateText, "+00:00");
    const description = stripTags(textOf(kid(entry, "description") ?? kid(entry, "summary")));
    const content = stripTags(textOf(kid(entry, "content:encoded") ?? kid(entry, "content")));
    const categories = kids(entry, "category").map((c) => (c.attrs.term ?? textOf(c)).trim()).filter(Boolean);
    const doi = entryDoi(entry);
    out.push({
      url,
      title,
      summary: description ? truncate(description, 1500) : content ? truncate(content, 1500) : undefined,
      body: content && content.length > description.length ? truncate(content, 12000) : undefined,
      publishedAt,
      dateOnly,
      ids: doi ? { doi } : {},
      extra: categories.length ? { categories } : undefined,
      key: doi ? `doi:${doi}` : undefined,
    });
  }
  return out;
}

export const collectRss: Collector = async (source) => {
  const feedUrls: string[] = source.config.feedUrls ?? [];
  const candidates: Candidate[] = [];
  const errors: string[] = [];
  let fetched = 0;
  for (const feedUrl of feedUrls) {
    try {
      const { text, finalUrl } = await fetchText(feedUrl, { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5" });
      const items = parseFeed(text, finalUrl);
      if (items.length === 0) errors.push(`${feedUrl}：解析出 0 条（可能不是 RSS）`);
      fetched += items.length;
      candidates.push(...items);
    } catch (err) {
      errors.push(`${feedUrl}：${(err as Error).message}`);
    }
  }
  // 同一信源的多个 feed 可能重复收录同一篇
  const seen = new Set<string>();
  const unique = candidates.filter((c) => {
    const k = c.key ?? c.url;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { candidates: unique, errors, fetched };
};
