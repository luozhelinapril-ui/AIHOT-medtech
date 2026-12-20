import type { Item } from "../lib/types.ts";
import { normalizeEvidence } from "./evidence.ts";

// IR 页面常把国家选择器、导航放在新闻之前。先定位正文，再在原预算内截取连续文本。
// 证据和金额依旧对整篇源文校验，正文片段之间不拼接成一句话。
export function commercialInput(item: Pick<Item, "title" | "summary" | "body">, limit: number) {
  const title = normalizeEvidence(item.title);
  const summary = normalizeEvidence(item.summary ?? "");
  const body = normalizeEvidence(item.body ?? "");
  if (!body || body === summary) return summary.slice(0, limit);
  const start = body.toLowerCase().indexOf(title.toLowerCase());
  const article = (start < 0 ? body : body.slice(start + title.length)).trim();
  const teaser = summary.replace(/ The post .* appeared first on [^.]+\s*\.$/i, "");
  const content = !article || article.includes(teaser) || teaser.includes(article) ? (article.length > teaser.length ? article : teaser)
    : [article, teaser].join("\n");
  return content.slice(0, limit);
}
