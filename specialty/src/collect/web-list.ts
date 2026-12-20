// web_list 采集：列表页 → 条目链接 → 日期/正文。中文监管与行业媒体大多没有 RSS，靠这里。
import type { SourceConfig, SourceHealth } from "../lib/types.ts";
import { fetchText } from "../lib/http.ts";
import { anchors, absoluteUrl, extractFirst, extractMainText, metaPublishedAt } from "../lib/html.ts";
import { dateFromFilename, parseDateText } from "../lib/time.ts";
import { blockedHealth, makeItem, noteFetch, saveSnapshot, type CollectContext, type RawItem, type SourceResult } from "./common.ts";

function pageUrl(base: string, pagination: NonNullable<SourceConfig["config"]["pagination"]>, page: number): string {
  if (pagination.urlTemplate) return pagination.urlTemplate.replace("{page}", String(page));
  const url = new URL(base);
  url.searchParams.set(pagination.param, String(page));
  return url.toString();
}

/** 在锚点附近找日期：列表页通常把日期放在相邻节点或图片路径里。 */
function surroundingDate(html: string, index: number, patterns: string[]): { iso: string; precision: "datetime" | "date" | "relative" } | undefined {
  const window = html.slice(Math.max(0, index - 1500), index + 2500);
  for (const pattern of patterns) {
    const match = window.match(new RegExp(pattern, "i"));
    if (match?.[1]) {
      const parsed = parseDateText(match[1]);
      if (parsed) return parsed;
    }
  }
  return undefined;
}

export async function collectWebList(source: SourceConfig, ctx: CollectContext, health: SourceHealth): Promise<SourceResult> {
  const items: RawItem[] = [];
  const listUrls = source.config.listUrls ?? (source.url ? [source.url] : []);
  const itemPattern = new RegExp(source.config.itemUrlPattern ?? "/$", "i");
  const pagination = source.config.pagination;
  const maxItems = source.config.maxItemsPerRun ?? 40;
  const seenHrefs = new Set<string>();
  let oldestSeen: string | undefined;
  let stoppedByLimit = false;
  let hadAnchors = false;
  // 只看滚动窗口所需的最近 8 天；比这更老的不归档，也让分页可以自然结束。
  const cutoff = Date.parse(ctx.mode === "backfill" ? ctx.from : new Date(Date.parse(`${ctx.collectionDate}T00:00:00+08:00`) - 7 * 86_400_000).toISOString());

  for (const listUrl of listUrls) {
    const startPage = pagination?.startAt ?? 1;
    const maxPages = pagination?.maxPages ?? 1;
    for (let page = startPage; page < startPage + maxPages; page++) {
      const url = pagination ? pageUrl(listUrl, pagination, page) : listUrl;
      let pageAnchors: ReturnType<typeof anchors>;
      let pageHtml = "";
      try {
        const response = await fetchText(url, {
          timeoutMs: 25_000,
          retries: 1,
          fetcher: ctx.fetchImpl,
          validate: (body) => body.length > 500 && /<a\b/i.test(body)
        });
        noteFetch(health, response, await saveSnapshot(ctx, source.id, "html", response.body));
        pageHtml = response.body;
        pageAnchors = anchors(pageHtml).filter((anchor) => anchor.text.length >= 5 && itemPattern.test(anchor.href));
        if (pageAnchors.length) hadAnchors = true;
        if (!pageAnchors.length) {
          health.pagination.reason = health.pagination.reason ?? `${url}: 列表页 0 个匹配条目（可能无更新或结构变更）`;
          break;
        }
      } catch (error) {
        blockedHealth(health, error, [url]);
        if (health.status === "blocked") return { items, health };
        break;
      }

      let newOnPage = 0;
      let pageOldest: string | undefined;
      for (const [index, anchor] of pageAnchors.entries()) {
        const absolute = absoluteUrl(anchor.href, url);
        if (!absolute || seenHrefs.has(absolute)) continue;
        seenHrefs.add(absolute);
        newOnPage++;

        const filenameDate = source.config.dateFromFilename ? dateFromFilename(absolute) : undefined;
        let date: { iso: string; precision: "datetime" | "date" | "relative" } | undefined = filenameDate
          ? { iso: new Date(`${filenameDate}T00:00:00+08:00`).toISOString(), precision: "date" }
          : undefined;
        // AAO 每条新闻的日期和摘要在标题之后，截在下一条标题之前，避免借用邻项日期。
        const row = source.config.summaryPattern ? pageHtml.slice(anchor.index, pageAnchors[index + 1]?.index) : "";
        const summary = row ? extractFirst(row, [source.config.summaryPattern!]) : undefined;
        if (row && source.config.listDatePatterns?.length) {
          const value = extractFirst(row, source.config.listDatePatterns);
          const stamp = value ? Date.parse(value + " GMT") : NaN;
          if (Number.isFinite(stamp)) date = { iso: new Date(stamp).toISOString(), precision: "date" };
        } else if (!date && source.config.listDatePatterns?.length) {
          date = surroundingDate(pageHtml, anchor.index, source.config.listDatePatterns);
        }
        if (date && (Date.parse(date.iso) < cutoff || (ctx.mode === "backfill" && Date.parse(date.iso) >= Date.parse(ctx.to)))) continue;

        let body: string | undefined;
        let detailFetched = false;
        if (!date || (!summary && source.config.detailDatePatterns?.length)) {
          try {
            const detail = await fetchText(absolute, {
              timeoutMs: 25_000,
              retries: 1,
              fetcher: ctx.fetchImpl,
              validate: (text) => text.length > 500
            });
            noteFetch(health, detail, await saveSnapshot(ctx, source.id, "html", detail.body));
            detailFetched = true;
            const detailDate =
              (source.config.detailDatePatterns?.length ? extractFirst(detail.body, source.config.detailDatePatterns) : undefined) ?? metaPublishedAt(detail.body);
            if (!date && detailDate) {
              const parsed = parseDateText(detailDate);
              if (parsed) date = parsed;
            }
            body = extractMainText(detail.body);
          } catch (error) {
            blockedHealth(health, error, [absolute]);
            if (health.status === "blocked") return { items, health };
            if (!date) continue;
          }
        }

        if (!date) {
          health.status = "error";
          health.error = [health.error, `${absolute}: 无法确定发布日期，已跳过（不拿采集时间冒充新闻日期）`].filter(Boolean).join("; ");
          continue;
        }
        if (ctx.mode === "backfill" && Date.parse(date.iso) >= Date.parse(ctx.to)) continue;
        if (Date.parse(date.iso) < cutoff) {
          if (!pageOldest || date.iso < pageOldest) pageOldest = date.iso;
          continue;
        }

        items.push(
          makeItem({
            source,
            url: absolute,
            title: anchor.text,
            summary,
            body,
            publishedAt: date.iso,
            datePrecision: date.precision,
            dateSource: date.precision === "relative" ? "relative" : source.config.dateFromFilename ? "filename" : detailFetched ? "detail" : "feed",
            extra: { listUrl: url, page, detailFetched },
            collectedAt: ctx.now.toISOString()
          })
        );
        health.parsed++;
        health.validDates++;
        if (!health.earliest || date.iso < health.earliest) health.earliest = date.iso;
        if (!health.latest || date.iso > health.latest) health.latest = date.iso;
        if (!oldestSeen || date.iso < oldestSeen) oldestSeen = date.iso;
        if (items.length >= maxItems) {
          stoppedByLimit = true;
          break;
        }
      }
      health.pagination.pages++;
      if (newOnPage === 0) {
        health.pagination.reason = health.pagination.reason ?? `${url}: 第 ${page} 页无新条目（分页可能为客户端渲染）`;
        break;
      }
      if (stoppedByLimit) break;
      if (pagination && page === startPage + maxPages - 1) {
        health.pagination.truncated = true;
        health.pagination.reason = health.pagination.reason ?? `达到 maxPages=${maxPages}`;
      }
    }
  }
  health.pagination.complete = health.status === "ok" && !health.pagination.truncated && !stoppedByLimit;
  if (stoppedByLimit) {
    health.pagination.truncated = true;
    health.pagination.reason = health.pagination.reason ?? `达到 maxItemsPerRun=${maxItems}`;
  }
  if (health.parsed === 0 && !health.error) {
    if (hadAnchors) {
      health.status = "no_update";
      health.pagination.reason ??= `列表页有条目，但未命中本期窗口（起点 ${new Date(cutoff).toISOString()}）`;
    } else {
      health.status = "error";
      health.error = `所有列表页均未解析到条目（${listUrls.length} 个页面）`;
    }
  }
  return { items, health };
}
