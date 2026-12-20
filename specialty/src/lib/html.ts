// 轻量 HTML 工具：只依赖正则，不引入 DOM。够用于列表页链接、日期和正文提取；
// 结构复杂到正则不可靠的站点应标 probe，而不是猜。

export function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

export function stripTags(value: string): string {
  return decodeEntities(
    value
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function plainText(value: string): string {
  return stripTags(value).replace(/\s+/g, " ").trim();
}

export interface Anchor {
  href: string;
  text: string;
  html: string;
  index: number;
}

export function anchors(html: string): Anchor[] {
  const result: Anchor[] = [];
  const regex = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html))) {
    const attrs = match[1];
    const href = attrs.match(/\bhref\s*=\s*(["'])(.*?)\1/i)?.[2] ?? "";
    result.push({ href: decodeEntities(href), text: plainText(match[2]), html: match[2], index: match.index });
  }
  return result;
}

export function absoluteUrl(href: string, base: string): string | undefined {
  try {
    return new URL(href, base).toString();
  } catch {
    return undefined;
  }
}

export function metaContent(html: string, name: string): string | undefined {
  const head = html.slice(0, 30_000);
  const pattern = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']*)["']`, "i");
  const reversed = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${name}["']`, "i");
  return decodeEntities(head.match(pattern)?.[1] ?? head.match(reversed)?.[1] ?? "").trim() || undefined;
}

/** 按给定的正则（第 1 个捕获组）从 HTML 中提取文本。 */
export function extractFirst(html: string, patterns: string[]): string | undefined {
  for (const pattern of patterns) {
    const match = html.match(new RegExp(pattern, "i"));
    if (match?.[1]) {
      const text = plainText(match[1]);
      if (text) return text;
    }
  }
  return undefined;
}

const CONTENT_CONTAINERS = [
  /<article\b[^>]*>([\s\S]*?)<\/article>/i,
  /<div[^>]+class=["'][^"']*(?:article-content|article_content|content-detail|detail-content|post-content|rich_media_content|TRS_Editor)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
  /<div[^>]+id=["'](?:content|article|zoom|UCAP-CONTENT)["'][^>]*>([\s\S]*?)<\/div>/i,
  /<main\b[^>]*>([\s\S]*?)<\/main>/i
];

/** 正文提取：优先已知容器，否则退到 body；过短视为提取失败，不写假正文。 */
export function extractMainText(html: string): string | undefined {
  for (const container of CONTENT_CONTAINERS) {
    const match = html.match(container);
    if (!match) continue;
    const text = stripTags(match[1]);
    if (text.length >= 200) return text.slice(0, 20_000);
  }
  const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? html;
  const text = stripTags(body);
  return text.length >= 200 ? text.slice(0, 20_000) : undefined;
}

export function metaPublishedAt(html: string): string | undefined {
  const candidates = [
    metaContent(html, "article:published_time"),
    metaContent(html, "pubdate"),
    metaContent(html, "publishdate"),
    metaContent(html, "date"),
    metaContent(html, "og:published_time")
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return undefined;
}
