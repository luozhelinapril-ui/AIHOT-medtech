// 网址规范化，用于去重。思路来自 AIHOT（MIT 许可，https://github.com/KKKKhazix/AIHOT，packages/backend/src/lib/url.ts）。

const TRACKING_PARAMS = /^(utm_[a-z]+|spm|ref|ref_src|ref_url|source|fbclid|gclid|igshid|mc_cid|mc_eid|_hsenc|_hsmi|mkt_tok|rss|feed)$/i;

/** 规范形式：小写主机、去掉 www、去掉片段和跟踪参数、参数排序、去掉末尾斜杠。 */
export function normalizeUrl(input: string): string | null {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  u.hash = "";
  u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
  u.protocol = "https:";
  if (u.port === "443" || u.port === "80") u.port = "";
  for (const key of [...u.searchParams.keys()]) if (TRACKING_PARAMS.test(key)) u.searchParams.delete(key);
  u.searchParams.sort();
  let s = u.toString();
  if (s.endsWith("/") && u.pathname !== "/") s = s.slice(0, -1);
  return s;
}

/** 把相对链接按基准地址补全。 */
export function absoluteUrl(href: string, base: string): string | null {
  try {
    return new URL(href, base).toString();
  } catch {
    return null;
  }
}
