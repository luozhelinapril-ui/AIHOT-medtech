// PubMed：E-utilities esearch（按入库日期 EDAT 取最近的 PMID）+ efetch（XML，取标题、摘要、期刊、DOI、单位）。
// 全部归档；超过 dailyCap 的部分由判断层按优先级截断（judge/priority.ts），不在这里丢。
import { fetchJson, fetchText } from "../lib/http.ts";
import { parseXml, descendants, kid, kids, kidText, textOf, type XmlNode } from "../lib/xml.ts";
import { collapse, truncate } from "../lib/text.ts";
import type { Candidate, Collector } from "./types.ts";

const EUTILS = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";

function keyParams(): string {
  const key = process.env.NCBI_API_KEY;
  return `&tool=aihot-medtech${key ? `&api_key=${encodeURIComponent(key)}` : ""}`;
}
const interval = () => (process.env.NCBI_API_KEY ? 120 : 380);

function pad(n: string) { return n.padStart(2, "0"); }

/** 一篇 PubmedArticle → 候选条目。 */
export function parseArticle(article: XmlNode): Candidate | null {
  const citation = kid(article, "MedlineCitation");
  const pmid = kidText(citation, "PMID");
  const art = kid(citation, "Article");
  const title = collapse(textOf(kid(art, "ArticleTitle")));
  if (!pmid || !title) return null;
  const abstract = kids(kid(art, "Abstract"), "AbstractText")
    .map((a) => (a.attrs.Label ? `${a.attrs.Label}: ` : "") + collapse(textOf(a)))
    .join("\n");
  const journal = kidText(kid(art, "Journal"), "Title");
  const pubTypes = descendants(kid(art, "PublicationTypeList"), "PublicationType").map((p) => collapse(textOf(p)));
  const doi = (kids(art, "ELocationID").find((e) => e.attrs.EIdType === "doi") ??
    descendants(article, "ArticleId").find((e) => e.attrs.IdType === "doi"));
  const affiliations = [...new Set(descendants(kid(art, "AuthorList"), "Affiliation").map((a) => collapse(textOf(a))))].slice(0, 6);
  const keywords = descendants(citation, "Keyword").map((k) => collapse(textOf(k))).slice(0, 12);
  const entrez = descendants(article, "PubMedPubDate").find((d) => d.attrs.PubStatus === "entrez");
  const y = kidText(entrez, "Year"), m = kidText(entrez, "Month"), d = kidText(entrez, "Day");
  const publishedAt = y && m && d ? new Date(`${y}-${pad(m)}-${pad(d)}T00:00:00Z`).toISOString() : null;
  const doiText = doi ? textOf(doi).trim().toLowerCase() : undefined;
  return {
    url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
    title,
    summary: abstract ? truncate(abstract, 1500) : undefined,
    body: abstract ? truncate(abstract, 8000) : undefined,
    publishedAt,
    dateOnly: true,
    ids: { pmid, ...(doiText ? { doi: doiText } : {}) },
    lang: "en",
    extra: { journal, pubTypes, affiliations, keywords },
    key: `pmid:${pmid}`,
  };
}

export function parseEfetch(xml: string): Candidate[] {
  return descendants(parseXml(xml), "PubmedArticle").map(parseArticle).filter((c): c is Candidate => c !== null);
}

export const collectPubmed: Collector = async (source, ctx) => {
  const query: string = source.config.query;
  const fetchMax: number = source.config.fetchMax ?? 200;
  // EDAT 按天计；多取一天的余量，重复的由去重挡掉
  const days = Math.max(2, Math.ceil((ctx.now.getTime() - ctx.since.getTime()) / 86_400_000) + 1);
  const searchUrl = `${EUTILS}/esearch.fcgi?db=pubmed&retmode=json&datetype=edat&reldate=${days}&retmax=${fetchMax}&term=${encodeURIComponent(query)}${keyParams()}`;
  const search = await fetchJson<{ esearchresult?: { idlist?: string[]; count?: string } }>(searchUrl, { minIntervalMs: interval() });
  const ids = search.esearchresult?.idlist ?? [];
  const errors: string[] = [];
  if (Number(search.esearchresult?.count ?? 0) > fetchMax) {
    errors.push(`命中 ${search.esearchresult?.count} 条，超过 fetchMax ${fetchMax}，只取了最新的 ${fetchMax} 条`);
  }
  const candidates: Candidate[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    try {
      const { text } = await fetchText(`${EUTILS}/efetch.fcgi?db=pubmed&retmode=xml&id=${batch.join(",")}${keyParams()}`, { minIntervalMs: interval(), accept: "application/xml" });
      candidates.push(...parseEfetch(text));
    } catch (err) {
      errors.push(`efetch 第 ${i / 100 + 1} 批失败：${(err as Error).message}`);
    }
  }
  return { candidates, errors, fetched: ids.length };
};
