// 两个版本使用完全相同的刊出稿件，验证后封装为单页，手机切换，宽屏并排。
import assert from "node:assert/strict";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { writeTextAtomic } from "../src/lib/fsx.ts";
import type { Edition } from "../src/lib/types.ts";
import { readerHtml } from "../src/compose/reader.ts";

const [before, after, output] = process.argv.slice(2);
if (!before || !after || !output) throw Error("参数为原回放目录、同批新版回放目录和输出 HTML 路径");
const read = (root: string, name: string) => readFile(path.join(root, name), "utf8");
const editions: Edition[] = [];
for (const e of JSON.parse(await read(before, "manifest.json")).editions) {
  const file = e.issueId.replace("__", "-") + ".json";
  const earlier: Edition = JSON.parse(await read(before, file));
  const current: Edition = JSON.parse(await read(after, file));
  const content = (x: Edition) => x.items.map(i => [i.itemId, i.title, i.summary, i.whyItMatters, i.url, i.publishedAt]);
  assert.deepEqual(content(current), content(earlier), "对照稿件不一致 " + file);
  editions.push(current);
}
const day = editions.at(-1)!.issueDate;
assert(/^\d{4}-\d{2}-\d{2}$/.test(day));
const frame = (html: string) => html.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
// 定位到最后一期。嵌入文档的锚点不能让外层页面跳转。
function localLinks(html: string, old: boolean) {
  return html.replace("</html>", `<script>
    const original=${old};
    function jump(id){
      const el=document.getElementById(id);
      if(!el)return;
      if(original){el.scrollIntoView();return}
      for(const piece of document.querySelectorAll("article"))piece.hidden=piece!==el;
      for(const a of document.querySelectorAll("nav a")){
        if(a.hash==="#"+id)a.setAttribute("aria-current","page");else a.removeAttribute("aria-current");
      }
      scrollTo(0,0);
    }
    document.addEventListener("click",ev=>{
      const a=ev.target.closest("a[href^='#']");
      if(a){ev.preventDefault();jump(a.getAttribute("href").slice(1))}
    });
    window.addEventListener("load",()=>jump("d${day}"));
  </script></html>`);
}
const original = localLinks(await read(before, "reader.html"), true);
const updated = localLinks(readerHtml(editions), false);
await writeTextAtomic(output, `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>同稿对照 · 海外外科器械日报</title>
<style>
*{box-sizing:border-box}body{margin:auto;height:100vh;height:100dvh;display:grid;grid-template-columns:1fr 1fr;grid-template-rows:auto 1fr;max-width:1400px;background:#e1eaf2;font:600 15px/44px -apple-system,"PingFang SC",sans-serif}
input{position:absolute;opacity:0}label{text-align:center;background:#f5f8fb;color:#546577;cursor:pointer}
input:checked+label{background:#0f3155;color:#fff}input:focus-visible+label{outline:solid #e58116;outline-offset:-3px}
iframe{border:0;width:100%;height:100%;min-width:0;min-height:0;grid-column:1/-1;grid-row:2}
#old:checked~.after,#new:checked~.before{visibility:hidden}
@media(min-width:820px){input{display:none}body{column-gap:12px}iframe.before{grid-column:1}iframe.after{grid-column:2}body iframe{visibility:visible!important}body label,body input:checked+label{cursor:default;background:#0f3155;color:white}}
</style></head><body>
<input id="old" type="radio" name="view"><label for="old">Before　原版</label>
<input id="new" type="radio" name="view" checked><label for="new">After　手机版</label>
<iframe class="before" title="原版" srcdoc="${frame(original)}"></iframe>
<iframe class="after" title="同批稿件手机版" srcdoc="${frame(updated)}"></iframe></body></html>`);
console.log(`同稿核对通过 · ${editions.length} 期 · ${editions.flatMap(e => e.items).length} 条 · ${output}`);
