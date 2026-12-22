// 本地单期比较。复用已经核验的稿件，只写 reports/，不提交出版记忆。
import { join } from "node:path";
import { beijingDate, addDays, dayOfWeek } from "../src/lib/time.ts";
import { loadConfig } from "../src/lib/config.ts";
import { buildEditions } from "../src/compose/index.ts";
import { editionMarkdown, editionText } from "../src/compose/reader.ts";
import { writeTextAtomic } from "../src/lib/fsx.ts";

const day = process.argv[2] ?? beijingDate();
if (!/^\d{4}-\d\d-\d\d$/.test(day) || addDays(day, 0) !== day || ![1,2,3,4,5].includes(dayOfWeek(day))) {
  throw new Error("请指定工作日 YYYY-MM-DD");
}
process.chdir(join(import.meta.dirname, ".."));
const config = await loadConfig(true);
const result = await buildEditions({ issueDate: day, week: addDays(day, 1 - dayOfWeek(day)), config, source: "live", replay: false });
const ed = result.editions[0];
if (!ed.highlightIds?.length) throw new Error("暂无通过核验的短稿。请先检查当日专科判断与核验记录。");
const out = join("reports", "three-part", day, result.runId);
const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const source = (name: string, url: string) => /^https?:\/\/[^\s<>"]+$/i.test(url)
  ? `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${escape(name)} ↗</a>` : escape(name);
const sections = ed.sections.filter(s => s.itemIds.length);
let n = 0;
const body = sections.map(section => {
  const stories = section.itemIds.map(id => {
    const item = ed.items.find(i => i.itemId === id)!;
    const brief = item.brief, review = brief?.review;
    if (!brief || !review || review.paragraphs.join("") !== brief.body || !result.verifiedIds?.has(id)) throw Error("缺少有效核验稿");
    const extra = review.primary;
    const credit = [item.reconstruction && "补采", item.late && "晚到", source(item.sourceName, item.url),
      extra && extra.url !== item.url && source(extra.label, extra.url)].filter(Boolean).join(" · ");
    return `<article><h3><b>${String(++n).padStart(2, "0")}</b>${escape(brief.title)}</h3>
      ${review.paragraphs.map(p => `<p>${escape(p)}</p>`).join("")}<small>${credit}</small></article>`;
  }).join("");
  return `<section id="${section.id}"><h2>${section.name}${section.id === "specialty" ? " · " + escape(ed.topicName) : ""}</h2>${stories}</section>`;
}).join("");
const nav = sections.map(s => `<a href="#${s.id}">${s.name} <b>${s.itemIds.length}</b></a>`).join("");
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>外科器械日报 · ${day} · 三段式样稿</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f2f4f4;color:#162d37;font:16px/1.8 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:690px;margin:auto;background:white;padding:30px clamp(18px,5vw,50px);overflow-wrap:anywhere}
header,nav{display:flex;align-items:center;justify-content:space-between;color:#526674;font-size:14px}
header{border-top:4px solid #153746;padding-top:14px}h1{font-size:30px;letter-spacing:.07em;margin:12px 0}
nav{border-block:1px solid #cee0e0;padding:9px 0}a{color:#006760;text-decoration:none}a:hover{text-decoration:underline}
nav b{margin-left:3px}h2{font-size:16px;color:#006760;margin:28px 0 2px;line-height:1.5}
article{padding:14px 0;border-bottom:1px solid #e1e9eb;break-inside:avoid}h3{margin:0;font-size:20px;line-height:1.5}
h3 b{font:600 15px ui-monospace,monospace;color:#008079;margin-right:10px}p{margin:9px 0;color:#334953}
small,footer{font-size:13px;color:#576c78}footer{margin:24px 0}#flash h3{font-size:17px}#flash p{font-size:15px}
@media print{main{padding:0}body{background:white}nav{display:none}h2{break-after:avoid}}
</style><main><header><time>${day} · 周${"日一二三四五六"[dayOfWeek(day)]}</time><span>三段式样稿 · ${n} 条</span></header>
<h1>外科器械日报</h1><nav>${nav}</nav>${body}
<footer>北京 ${escape(config.calendar.window.endAt)} 截稿 · 综合回看 ${dayOfWeek(day) === 1 ? 72 : 24} 小时 · 专科回看 ${config.calendar.window.days} 天
<br>基于当期归档重新编排，未投递。${ed.healthStatus === "complete" ? "" : "信源覆盖不完整。"}</footer></main></html>`;
await writeTextAtomic(join(out, "preview.html"), html);
await writeTextAtomic(join(out, "reader.md"), editionMarkdown(ed));
await writeTextAtomic(join(out, "reader.txt"), editionText(ed));
console.log(sections.map(s => s.name + " " + s.itemIds.length + " 条").join(" · "), join(process.cwd(), out));
