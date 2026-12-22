// 只读取已核查的 Edition。单日和回放共用一套阅读界面，离线可用。
import type { Edition, EditionItem } from "../lib/types.ts";
import { dayOfWeek } from "../lib/time.ts";
import { highlights } from "./highlights.ts";

const escape = (input: string) => input.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const dayName = (date: string) => "周" + "日一二三四五六"[dayOfWeek(date)];
const statusLabels: Record<string, string> = {
  RECRUITING: "招募中", NOT_YET_RECRUITING: "尚未招募", COMPLETED: "登记已完成", ACTIVE_NOT_RECRUITING: "已停招"
};
const actions: Record<string, string> = {
  financing: "投融资", partnership: "合作", m_and_a: "并购", commercial_milestone: "商业化",
  trial_result: "临床结果", trial_status_change: "试验进展", regulatory_approval: "市场准入",
  regulatory_policy: "监管", product_launch: "产品", recall_safety: "器械安全", trial_start: "试验登记",
  review_or_guideline: "综述与指南", first_in_human: "首次人体研究"
};
const dateOf = (i: EditionItem) => i.publishedAt?.slice(5, 10).replace("-", "/") ?? "";
const specialty = (i: EditionItem) => i.specialties[0] === "综合/跨专科" ? "" : i.specialties[0] || "";
const safeUrl = (url: string) => /^https?:\/\/[^\s<>"]+$/i.test(url) ? url : "";

export function tagsFor(i: EditionItem) {
  const action = i.placement === "frontier" && !i.registryStatus ? "前沿" : actions[i.eventType ?? ""] ?? "研究";
  return [specialty(i), action, statusLabels[i.registryStatus ?? ""],
    i.late && "晚到", i.weekend && "周末", i.reconstruction && "事后补采",
    i.eventVersion > 1 && "有更新"].filter((v): v is string => !!v);
}

// 长标题按词组换行，避免把眼病名、术式、金额单位拆到两行。
function balanced(value: string) {
  return escape(value).replace(/青光眼|人工晶状体|眼压|内窥镜|内镜|脑机接口|二尖瓣|腰椎融合|左心耳封堵|[0-9][0-9,.]*\s*(?:[万亿]?(?:美元|欧元|人民币)|个月|例|台|度)/g,
    token => "<span class=\"unit\">" + token + "</span>");
}

// 召回按独立入口展示。其余稿件只归入一个抽屉，不重复主读。
export function restGroups(e: Edition) {
  const top = new Set(highlights(e).map(i => i.itemId));
  const groups = new Map<string, EditionItem[]>();
  for (const i of e.items) {
    if (top.has(i.itemId)) continue;
    const name = i.eventType === "recall_safety" ? "器械安全" :
      i.placement === "global" ? "全球要闻" : specialty(i) || "其他研究";
    const rows = groups.get(name) ?? [];
    rows.push(i);
    groups.set(name, rows);
  }
  return groups;
}

function health(e: Edition) {
  return e.healthStatus === "blocked" ? "部分信源受阻" : e.healthStatus === "degraded" ? "信源覆盖不完整" : "";
}

function credit(i: EditionItem) {
  const text = escape([i.sourceName, dateOf(i)].filter(Boolean).join(" · "));
  const original = safeUrl(i.url) ? `<a class="source" target="_blank" rel="noopener noreferrer" href="${escape(i.url)}">${text} ↗</a>` : text;
  const check = i.brief?.review?.primary;
  if (!check || !safeUrl(check.url) || check.url === i.url) return original;
  return original + ` · <a class="source" target="_blank" rel="noopener noreferrer" href="${escape(check.url)}">${escape(check.label)} ↗</a>`;
}

function detail(i: EditionItem) {
  const places = i.market?.countries?.join("、") || i.region;
  const market = i.market && i.market.basis !== "未知" && places && places !== "未知"
    ? `${escape(i.market.basis)} · ${escape(places)}` : "";
  const proof = i.marketSource && safeUrl(i.marketSource) ? ` <a href="${escape(i.marketSource)}" target="_blank" rel="noopener noreferrer">地区依据 ↗</a>` : "";
  const detailText = i.brief?.review?.primary?.corrects
    ? "<p>本条按较新的直接披露校正，详见上方核对来源。</p>"
    : `<p>${escape(i.summary)}</p>${i.whyItMatters ? `<p>${escape(i.whyItMatters)}</p>` : ""}`;
  return `<div class="full">${detailText}
    ${market ? `<small>${market}${proof}</small>` : ""}</div>`;
}

function compact(i: EditionItem, first: boolean, number = "") {
  const b = i.brief;
  const label = tagsFor(i).filter(t => !["事后补采", "周末", "晚到", "有更新"].includes(t) && !Object.values(statusLabels).includes(t));
  if (i.eventType === "trial_start" && statusLabels[i.registryStatus ?? ""] && !/招募|完成|停招/.test(b?.title ?? "")) {
    label.push(statusLabels[i.registryStatus!]);
  }
  const flags = [i.reconstruction && "补采", i.late && "晚到", i.weekend && "周末"].filter(Boolean).join(" · ");
  return `<section class="story${first ? " lead" : ""}" data-item="${escape(i.itemId)}">
    <div class="kicker">${escape(label.join(" · "))}</div>
    <h2>${number}${balanced(b?.title ?? i.title)}</h2>${paragraphs(i).map(p => `<p>${balanced(p)}</p>`).join("")}
    <div class="actions"><div>${credit(i)}${flags ? " · " + flags : ""}</div><details>
    <summary aria-label="展开或收起全文">详读</summary>
    <div class="copy"><small>${escape(tagsFor(i).join(" · "))}</small>${detail(i)}</div></details></div></section>`;
}

function list(name: string, rows: EditionItem[]) {
  return `<details class="group"><summary>${escape(name)} <span>${rows.length} 条</span></summary>
    ${rows.map(i => `<details class="row" data-item="${escape(i.itemId)}"><summary>
    <small>${escape(tagsFor(i).join(" · "))}</small>${escape(i.title)}</summary>
    ${credit(i)}${detail(i)}</details>`).join("")}</details>`;
}

function heading(e: Edition, item: EditionItem) {
  if (e.layout !== "three-part") return "";
  const section = e.sections.find(s => s.itemIds[0] === item.itemId);
  if (!section) return "";
  return section.id === "specialty" ? section.name + "｜" + e.topicName : section.name;
}

function issue(e: Edition) {
  const top = highlights(e);
  const three = e.layout === "three-part";
  const groups = three ? new Map<string, EditionItem[]>() : restGroups(e);
  const safety = groups.get("器械安全") ?? [];
  groups.delete("器械安全");
  const count = three ? 0 : e.items.length - top.length - safety.length;
  const stats = three ? e.sections.filter(s => s.itemIds.length).map(s => escape(s.name) + " " + s.itemIds.length + " 条").join(" · ")
    : `先读 ${top.length} 条　共 ${e.items.length} 条`;
  const day = escape(e.issueDate);
  const stamp = new Date(Date.parse(e.windowEnd) + 8 * 3600_000).toISOString().slice(11, 16);
  return `<article id="d${day}">
    <div class="date">${day} · ${dayName(e.issueDate)}${e.replay ? " · 历史回放" : ""}${health(e) ? " · " + health(e) : ""}</div>
    <h1>${three ? "外科器械日报" : escape(e.topicName)}</h1>
    ${top.length ? `<div class="stats">${stats}</div>` : "<p>本期暂无精选。</p>"}
    ${safety.length ? list("器械安全", safety) : ""}
    ${top.map((i,k) => {
      const section = heading(e, i);
      return (section ? `<h3>${escape(section)}</h3>` : "") + compact(i, !k, three ? String(k + 1).padStart(2, "0") + "｜" : "");
    }).join("")}
    ${count ? `<h3>再读 ${count} 条</h3>${Array.from(groups, ([name, rows]) => list(name, rows)).join("")}` : ""}
    <footer>北京时间 ${stamp} 截稿。全球要闻回看 ${dayOfWeek(e.issueDate) === 1 ? "72" : "24"} 小时，专科回看 7 天。${e.replay ? "含事后补采，未按当时实际送达计时。" : ""}${health(e) ? health(e) + "。" : ""}</footer>
  </article>`;
}

export function readerHtml(editions: Edition[]): string {
  const nav = editions.map(e => `<a href="#d${escape(e.issueDate)}">${dayName(e.issueDate)}<b>${e.issueDate.slice(-2)}</b></a>`).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>海外外科器械日报 · ${escape(editions.at(-1)?.issueDate ?? "")}</title>
  <style>
  :root{color-scheme:light;--ink:#0f1b2a;--blue:#0054a3;--muted:#526579;--line:#dce4ed}
  *{box-sizing:border-box}body{margin:0;background:#f5f8fb;color:var(--ink);font:16px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;overflow-wrap:anywhere}
  main{max-width:680px;margin:auto;background:white;padding:0 clamp(16px,4vw,30px) 36px;min-height:100vh}
  header,nav,.actions,.stats{display:flex;align-items:center;justify-content:space-between}
  header{padding:15px 0 10px;border-bottom:2px solid var(--ink);font-weight:700;letter-spacing:.05em;font-size:16px}
  header i{width:26px;height:6px;background:var(--blue)}
  a{color:var(--blue);text-decoration:none}
  a:focus-visible,summary:focus-visible{outline:2px solid var(--blue);outline-offset:1px}
  nav{border-bottom:1px solid var(--line)}nav a{flex:1;text-align:center;line-height:44px;color:var(--muted);font-size:14px;border-bottom:3px solid transparent}
  nav b{font-size:13px;margin-left:4px;font-weight:400}nav a[aria-current]{color:var(--blue);font-weight:700;border-color:var(--blue)}
  .date,.stats,footer,.actions,small,.kicker,.row .source{color:var(--muted);font-size:13px;line-height:1.6}
  .date{margin:20px 0 8px}h1,h2,h3,p{margin:0}h1{font-size:22px;line-height:1.4;padding-left:11px;border-left:6px solid var(--blue)}
  .stats{margin:5px 0 13px}summary{cursor:pointer;list-style:none}summary::-webkit-details-marker{display:none}
  .story{border-top:1px solid var(--line);padding:17px 0 7px}
  .kicker{color:var(--blue);font-weight:600;margin-bottom:4px}
  h2{font-size:18px;line-height:1.5;text-wrap:balance}.unit{display:inline-block;max-width:100%}.lead h2{font-size:21px;line-height:1.45}
  p{margin-top:6px;line-height:1.75;color:#24384d;text-wrap:pretty}
  .actions{display:grid;grid-template-columns:1fr auto;align-items:center;margin-top:2px}
  .actions details{display:contents}.actions details::details-content{grid-column:1/-1}.actions .copy{grid-column:1/-1;background:#f5f8fb;padding:12px 14px;margin:0 0 12px}
  .actions summary,.source{display:inline-block;min-height:42px;padding:10px 0}.actions summary{color:var(--muted);min-width:58px;text-align:right}
  summary::after{content:"＋";color:var(--muted);margin-left:6px;float:right}details[open]>summary::after{content:"－"}
  .actions .source{color:var(--muted)}.full p{font-size:15px;margin:0 0 10px}.full small{display:block;margin-top:8px}
  h3{font-size:18px;line-height:1.5;margin:20px 0 10px}
  .group{border-top:1px solid var(--line)}.group>summary{font-weight:600;padding:12px 0}.group span{font-size:14px;color:var(--muted);font-weight:400;margin-left:6px}
  .row{border-top:1px dotted var(--line)}.row summary{padding:10px 0;line-height:1.6}.row small{display:block;margin-bottom:4px}
  .row summary::after{float:none}.row .source{color:var(--blue)}footer{border-top:1px solid var(--line);padding-top:14px;margin-top:10px}
  @media (max-width:350px){nav b{display:none}.date{font-size:12px}}
  </style></head><body><main>
  <header>海外外科器械日报<i aria-hidden="true"></i></header>
  ${editions.length>1 ? `<nav aria-label="选择日期">${nav}</nav>` : ""}
  ${editions.map(issue).join("")}</main>
  <script>
  function showDay(){
    const days=Array.from(document.querySelectorAll("article"));
    const day=days.find(el=>"#"+el.id===location.hash)||days.at(-1);
    for(const el of days)el.hidden=el!==day;
    for(const a of document.querySelectorAll("nav a")){
      if(a.hash==="#"+day.id)a.setAttribute("aria-current","page");else a.removeAttribute("aria-current");
    }
    window.scrollTo(0,0);
  }
  showDay();window.addEventListener("hashchange",showDay);
  </script></body></html>`;
}

function paragraphs(i: EditionItem) {
  const parts = i.brief?.review?.paragraphs;
  if (parts && parts.join("") === i.brief?.body) return parts;
  return i.brief?.body ? [i.brief.body] : [];
}

// 同一份短稿用于纯文本和可点来源的聊天稿。完整条目和原文网址保留在 JSON 与全文页。
function digest(e: Edition, links: boolean) {
  const mdText = (value: string) => value.replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/[\[\]*\x60\\]/g, c => "\\" + c);
  const plain = (value: string) => value.replace(/[\r\n]/g, " ");
  const format = (value: string) => links ? mdText(plain(value)) : plain(value);
  const date = e.issueDate.slice(5).replace("-", "/");
  const lines = [`${date} ${dayName(e.issueDate)}｜${e.layout === "three-part" ? "外科器械日报" : format(e.topicName)}`];
  const top = highlights(e);
  if (!top.length) lines.push(e.briefCandidateIds?.length ? "本期暂无精选，短稿未通过核验。" : "本期暂无精选。");
  for (const [n, item] of top.entries()) {
    const section = heading(e, item);
    if (section) lines.push((links ? "## " : "") + format(section));
    const title = item.brief?.title ?? item.title;
    const review = item.brief?.review;
    const label = review ? String(n + 1).padStart(2, "0") + "｜" : "";
    const flags = [item.reconstruction && "补采", item.late && "晚到"].filter(Boolean);
    const url = safeUrl(item.url);
    const primary = review?.primary;
    const extra = primary && primary.url !== url && safeUrl(primary.url) ? primary : undefined;
    const source = links && url ? `[${[...flags, "原文"].join("·")}](<${url}>)` +
      (extra ? ` [${format(extra.label)}](<${extra.url}>)` : "")
      : `〔${[...flags, format(item.sourceName), extra && format(extra.label)].filter(Boolean).join("·")}〕`;
    const body = paragraphs(item).map(format).join("\n\n");
    lines.push(label + format(title) + (links ? "  \n" : "\n") + [body, source].filter(Boolean).join(" "));
  }
  const note = [e.replay && "历史回放", health(e)].filter(Boolean).join(" · ");
  if (note) lines.push(note);
  return lines.join("\n\n") + "\n";
}

export const editionText = (e: Edition) => digest(e, false);
export const editionMarkdown = (e: Edition) => digest(e, true);
export const readerText = (editions: Edition[]) => editions.map(editionText).join("\n");
