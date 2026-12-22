// 把结构化日报（JSON 正本）渲染成公众号图文：内联样式的 HTML + 标题 + 摘要。
// 公众号会删掉 <style>、class 和脚本，外部图片会被过滤，正文外链点不了，
// 所以这里只用内联样式、不放图片，链接以纯文本集中放在文末（与 Markdown 版一致）。
// 纯函数，不访问网络，方便测试和本地预览。
import type { Edition, Entry } from "../compose/index.ts";
import { bjWeekday } from "../lib/time.ts";

export interface WechatStyle {
  /** headline：用当天头条做标题（超过 32 字时退回“刊名｜日期”）；dated：始终用“刊名｜日期”。 */
  titleStyle: "headline" | "dated";
  author: string;
}

export interface WechatArticle {
  title: string;
  author: string;
  digest: string;
  content: string;
}

export const LIMITS = { title: 32, author: 16, digest: 120, content: 20_000 };

const ACCENT = "#0b6e8a";
const S = {
  wrap: `font-size:15px;line-height:1.75;color:#333;letter-spacing:0.5px;`,
  lede: `margin:0 0 20px;padding:10px 14px;background:#f2f7f9;border-left:3px solid ${ACCENT};color:#444;`,
  h2: `margin:28px 0 12px;padding-bottom:6px;border-bottom:1px solid #d5e5eb;font-size:17px;font-weight:bold;color:${ACCENT};`,
  h3: `margin:18px 0 8px;font-size:16px;font-weight:bold;line-height:1.5;color:#1a1a1a;`,
  p: `margin:0 0 10px;`,
  why: `color:${ACCENT};`,
  src: `margin:0 0 6px;font-size:13px;color:#8a8a8a;`,
  tag: `display:inline-block;margin-right:6px;padding:0 6px;border-radius:3px;background:${ACCENT};color:#fff;font-size:12px;font-weight:normal;line-height:20px;vertical-align:2px;`,
  flash: `margin:0 0 8px;`,
  refs: `margin:28px 0 0;padding-top:10px;border-top:1px solid #e5e5e5;font-size:12px;line-height:1.6;color:#999;word-break:break-all;`,
  ref: `margin:0 0 4px;`,
  foot: `margin:16px 0 0;font-size:12px;color:#999;`,
};

const chars = (s: string) => Array.from(s).length;
const cut = (s: string, n: number) => (chars(s) <= n ? s : Array.from(s).slice(0, n - 1).join("") + "…");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const cnMonthDay = (day: string) => `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日`;
const cnDate = (d: string | null) => (d ? cnMonthDay(d) : "日期不详");
const cnClock = (iso: string) => {
  const bj = new Date(new Date(iso).getTime() + 8 * 3600_000).toISOString();
  return `${Number(bj.slice(5, 7))}月${Number(bj.slice(8, 10))}日 ${bj.slice(11, 16)}`;
};

function sourceLine(e: Entry): string {
  const also = e.alsoReportedBy.length ? `；另见 ${e.alsoReportedBy.map((a) => esc(a.sourceName)).join("、")}` : "";
  return `来源：${esc(e.sourceName)} · ${cnDate(e.date)} [${e.n}]${also}`;
}

function entryHtml(e: Entry, prefix: string): string {
  const progress = e.label === "进展" ? `<span style="${S.tag}">进展</span>` : "";
  return [
    `<h3 style="${S.h3}">${prefix}${progress}${esc(e.titleZh)}</h3>`,
    `<p style="${S.p}">${esc(e.summaryZh)}</p>`,
    `<p style="${S.p}"><strong style="${S.why}">为什么值得关注</strong>：${esc(e.whyItMatters)}</p>`,
    `<p style="${S.src}">${sourceLine(e)}</p>`,
  ].join("");
}

export function articleTitle(ed: Edition, style: WechatStyle["titleStyle"]): string {
  const dated = `${ed.title}｜${cnMonthDay(ed.day)}`;
  if (style === "headline" && ed.headline) {
    // 头条标题过长时试快讯版（更短）；都超过 32 字就用“刊名｜日期”，不截断成半句话
    const options = [ed.headline.titleZh, ed.headline.flashZh?.replace(/[。．.]$/, "")].map((x) => x?.trim()).filter(Boolean) as string[];
    const fit = options.find((x) => chars(x) <= LIMITS.title);
    if (fit) return fit;
  }
  return cut(dated, LIMITS.title);
}

export function renderWechatHtml(ed: Edition): string {
  const out: string[] = [`<section style="${S.wrap}">`];
  out.push(`<p style="${S.src}">${esc(ed.title)} · ${cnMonthDay(ed.day)} ${bjWeekday(ed.day)}</p>`);
  if (ed.lede) out.push(`<section style="${S.lede}">${esc(ed.lede)}</section>`);
  if (ed.headline) {
    out.push(`<h2 style="${S.h2}">头条</h2>`, entryHtml(ed.headline, ""));
    let i = 1;
    for (const s of ed.sections) {
      if (s.entries.length === 0) continue;
      out.push(`<h2 style="${S.h2}">${esc(s.name)}</h2>`);
      for (const e of s.entries) out.push(entryHtml(e, `${i++}. `));
    }
  }
  if (ed.flash.length) {
    out.push(`<h2 style="${S.h2}">快讯</h2>`);
    for (const e of ed.flash) out.push(`<p style="${S.flash}">· ${esc(e.flashZh)}<span style="color:#999;font-size:13px;">（${esc(e.sourceName)} [${e.n}]）</span></p>`);
  }
  if (ed.references.length) {
    out.push(`<section style="${S.refs}"><p style="${S.ref}"><strong>参考链接</strong>（复制到浏览器打开）</p>`);
    for (const r of ed.references) out.push(`<p style="${S.ref}">[${r.n}] ${esc(r.sourceName)}：${esc(r.url)}</p>`);
    out.push(`</section>`);
  }
  out.push(`<p style="${S.foot}">覆盖时段：${cnClock(ed.window.start)} – ${cnClock(ed.window.end)}（北京时间）。本文由 AI 自动采集、筛选与编写，内容以原文为准，不构成医疗或投资建议。</p>`);
  out.push(`</section>`);
  return out.join("\n");
}

export function buildArticle(ed: Edition, style: WechatStyle): WechatArticle {
  const content = renderWechatHtml(ed);
  if (content.length >= LIMITS.content) throw new Error(`公众号正文 ${content.length} 字符，超过上限 ${LIMITS.content}；请减少条目或精简样式`);
  return {
    title: articleTitle(ed, style.titleStyle),
    author: cut(style.author, LIMITS.author),
    digest: cut(ed.lede ?? "", LIMITS.digest),
    content,
  };
}

/** 本地预览：包一层手机宽度的页面，浏览器直接打开即可看效果。 */
export function previewPage(a: WechatArticle): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(a.title)}</title></head>
<body style="margin:0;background:#ededed;font-family:-apple-system,BlinkMacSystemFont,&quot;PingFang SC&quot;,&quot;Microsoft YaHei&quot;,sans-serif;"><div style="max-width:420px;margin:0 auto;padding:20px 16px;background:#fff;">
<h1 style="font-size:22px;line-height:1.4;margin:0 0 8px;">${esc(a.title)}</h1>
<p style="font-size:14px;color:#576b95;margin:0 0 20px;">${esc(a.author)}</p>
${a.content}
<p style="margin-top:30px;font-size:12px;color:#aaa;">摘要（分享卡片显示）：${esc(a.digest)}</p>
</div></body></html>\n`;
}

/** 专科日报只排版已核验的标题和段落。编号与手机精选、反馈一致。 */
export function buildSpecialtyArticle(issue: import("../lib/specialty.ts").SpecialtyIssue, style: WechatStyle): WechatArticle {
  const overview = esc(issue.overview || issue.topic + " · 精选 " + issue.stories.length + " 条");
  const days = issue.rotation?.map(day => `<span style="display:inline-block;margin-right:10px;">${esc(day)}</span>`).join("");
  const rotation = days ? `<p style="margin:5px 0 0;font-size:12px;line-height:1.6;color:#66757c;font-weight:normal;">${days}</p>` : "";
  const parts = [`<section style="${S.wrap}"><section style="${S.lede}">${overview}${rotation}</section>`];
  const refs: string[] = [];
  for (const s of issue.stories) {
    if (s.heading) parts.push(`<h2 style="${S.h2}">${esc(s.heading)}</h2>`);
    const extra = s.primary && s.primary.url !== s.url ? s.primary : undefined;
    const credit = [s.reconstruction && "补采", s.late && "晚到", s.source, extra?.label].filter(Boolean).join(" · ");
    parts.push(`<h3 style="${S.h3}">${String(s.n).padStart(2, "0")}｜${esc(s.titleZh)}</h3>`,
      ...s.paragraphs.map(p => `<p style="${s.section === "flash" ? S.flash : S.p}">${esc(p)}</p>`),
      `<p style="${S.src}">[${s.n}] ${esc(credit)}</p>`);
    refs.push(`<p style="${S.ref}">[${s.n}] ${esc(s.url)}${extra ? "<br/>" + esc(extra.label + " " + extra.url) : ""}</p>`);
  }
  if (issue.health !== "complete") parts.push(`<p style="${S.foot}">信源覆盖不完整</p>`);
  parts.push(`<section style="${S.refs}">原文链接${refs.join("")}</section></section>`);
  const content = parts.join("");
  if (content.length > LIMITS.content) throw new Error("专科正文超过公众号限制");
  return { title: cut("外科器械日报｜" + cnMonthDay(issue.day), LIMITS.title), author: cut(style.author, LIMITS.author),
    digest: cut((issue.overview || issue.topic) + "｜" + issue.stories[0].titleZh, LIMITS.digest), content };
}
