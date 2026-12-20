// PubMed E-utilities：增量检索 + 完整分页（retstart）+ efetch。
import type { SourceConfig, SourceHealth } from "../lib/types.ts";
import type { Queries } from "../lib/config.ts";
import { BlockedError, fetchText } from "../lib/http.ts";
import { XMLParser } from "fast-xml-parser";
import { makeItem, noteFetch, saveSnapshot, type CollectContext, type RawItem, type SourceResult } from "./common.ts";

const parser = new XMLParser({ ignoreAttributes: false, textNodeName: "#text", trimValues: true });
const arr = (value: unknown): any[] => (value == null ? [] : Array.isArray(value) ? value : [value]);
const str = (value: unknown): string => {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (value && typeof value === "object") return String((value as Record<string, unknown>)["#text"] ?? "");
  return "";
};
const clean = (value: string): string => value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function parsePubmedDate(node: any): { iso: string; precision: "datetime" | "date" } | undefined {
  if (!node) return undefined;
  const year = Number(str(node.Year));
  const monthText = str(node.Month);
  const day = Number(str(node.Day));
  const month = /^\d+$/.test(monthText) ? Number(monthText) : MONTHS[monthText.slice(0, 3).toLowerCase()];
  if (!year || !month) return undefined;
  const safeDay = day >= 1 && day <= 31 ? day : 0;
  const iso = `${year}-${String(month).padStart(2, "0")}-${String(safeDay || 1).padStart(2, "0")}T00:00:00Z`;
  if (Number.isNaN(Date.parse(iso))) return undefined;
  return { iso: new Date(iso).toISOString(), precision: safeDay ? "date" : "date" };
}

export async function collectPubmed(source: SourceConfig, ctx: CollectContext, queries: Queries, health: SourceHealth): Promise<SourceResult> {
  const items: RawItem[] = [];
  const maxRecords = source.config.maxRecords ?? 200;
  const fromDay = ctx.mode === "backfill" ? ctx.collectionDate : ctx.collectionDate;
  const from = ctx.mode === "backfill" ? ctx.from : new Date(Date.parse(ctx.from) - 6 * 86_400_000).toISOString();
  const to = ctx.to;
  const searches = Object.entries(queries.pubmed).map(([topic, term]) => ({ topic, term, label: `PubMed:${topic}` }));
  for (const [topic, branches] of Object.entries(queries.pubmedBranches ?? {})) for (const [name, term] of Object.entries(branches)) searches.push({ topic, term, label: `PubMed:${topic}:${name}` });
  for (const { topic, term, label } of searches) {
    try {
      const ids: string[] = [];
      let total = 0;
      let retstart = 0;
      const pageSize = Math.min(100, maxRecords);
      while (ids.length < maxRecords) {
        const search = new URL("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi");
        for (const [key, value] of Object.entries({
          db: "pubmed",
          term,
          retmode: "json",
          retmax: String(pageSize),
          retstart: String(retstart),
          sort: "pubdate",
          mindate: from.slice(0, 10).replaceAll("-", "/"),
          maxdate: to.slice(0, 10).replaceAll("-", "/"),
          datetype: "pdat"
        })) search.searchParams.set(key, value);
        const response = await fetchText(search.toString(), { timeoutMs: 20_000, retries: 2, fetcher: ctx.fetchImpl, validate: (body) => body.includes("esearchresult") });
        noteFetch(health, response, await saveSnapshot(ctx, source.id, "json", response.body));
        const parsed = JSON.parse(response.body) as { esearchresult?: { idlist?: string[]; count?: string } };
        const page = parsed.esearchresult?.idlist ?? [];
        total = Number(parsed.esearchresult?.count ?? 0);
        ids.push(...page);
        retstart += page.length;
        health.pagination.pages++;
        if (!page.length || retstart >= total) break;
        if (ids.length >= maxRecords) {
          health.pagination.truncated = true;
          health.pagination.reason = `${label}: 达到 maxRecords=${maxRecords}`;
          break;
        }
      }
      const unique = [...new Set(ids)].slice(0, maxRecords);
      if (!unique.length) {
        health.error = [health.error, `${label}: 0 条（正常无更新或查询过窄）`].filter(Boolean).join("; ");
        continue;
      }
      for (let offset = 0; offset < unique.length; offset += 100) {
        const chunk = unique.slice(offset, offset + 100);
        const fetchUrl = new URL("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi");
        for (const [key, value] of Object.entries({ db: "pubmed", id: chunk.join(","), retmode: "xml" })) fetchUrl.searchParams.set(key, value);
        const response = await fetchText(fetchUrl.toString(), { timeoutMs: 30_000, retries: 2, fetcher: ctx.fetchImpl, validate: (body) => body.includes("PubmedArticleSet") });
        noteFetch(health, response, await saveSnapshot(ctx, source.id, "xml", response.body));
        const parsed = parser.parse(response.body);
        for (const value of arr(parsed.PubmedArticleSet?.PubmedArticle)) {
          const article = value as any;
          const citation = article.MedlineCitation;
          const info = citation?.Article;
          const pmid = str(citation?.PMID);
          const title = clean(str(info?.ArticleTitle));
          if (!pmid || !title) continue;
          const date = parsePubmedDate(info?.ArticleDate ?? info?.Journal?.JournalIssue?.PubDate);
          const summary = clean(arr(info?.Abstract?.AbstractText).map(str).join(" "));
          const doi = arr(article.PubmedData?.ArticleIdList?.ArticleId).find((entry: any) => str(entry?.["@_IdType"]) === "doi");
          items.push(
            makeItem({
              source,
              url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
              externalId: `pmid-${pmid}`,
              title,
              summary: summary.slice(0, 2000),
              publishedAt: date?.iso ?? null,
              datePrecision: date?.precision ?? "unknown",
              dateSource: date ? "api" : "unknown",
              ids: { pmid, doi: str(doi) || undefined },
              extra: { query: label, specialty: queries.specialtyByBranch?.[label.slice("PubMed:".length)], journal: str(info?.Journal?.Title), pubTypes: arr(info?.PublicationTypeList?.PublicationType).map(str) },
              topics: [topic],
              collectedAt: ctx.now.toISOString()
            })
          );
          health.parsed++;
          if (date) {
            health.validDates++;
            if (!health.earliest || date.iso < health.earliest) health.earliest = date.iso;
            if (!health.latest || date.iso > health.latest) health.latest = date.iso;
          }
        }
      }
      health.error = health.error || (total > unique.length ? `${label}: 仅取 ${unique.length}/${total}（上限）` : undefined);
    } catch (error) {
      health.status = error instanceof BlockedError ? "blocked" : "error";
      health.error = [health.error, `${label}: ${String(error)}`].filter(Boolean).join("; ");
    }
  }
  health.pagination.complete = !health.pagination.truncated;
  void fromDay;
  return { items, health };
}
