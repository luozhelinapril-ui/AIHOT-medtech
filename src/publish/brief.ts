// 每日简报：给 ZL 的微信消息（由 Hermes 定时运行 `npm run -s brief` 后原样转发）。
// 微信聊天不渲染 Markdown，所以只用纯文本。编号与公众号正文、参考链接的 [n] 一致，反馈时直接说编号。
import type { Edition, Entry } from "../compose/index.ts";
import { isSpecialty, readSpecialty, schedule, usesThreePart, type SpecialtyIssue } from "../lib/specialty.ts";
import { bjWeekday } from "../lib/time.ts";
import { loadPublishConfig, publishRow, readEdition, wechatDelivery } from "./index.ts";

const md = (day: string) => `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日`;

export function renderBrief(day: string, ed: Edition | SpecialtyIssue | null, row = publishRow(day), enabled = loadPublishConfig().wechat.enabled): string {
  const out: string[] = [];
  if (!ed) return `外科器械日报 ${md(day)}：今天这期还没有生成。请检查 Mac Mini 是否在线（npm run status / ops/logs）。`;
  out.push(`外科器械日报 ${md(day)} ${bjWeekday(day)}`);
  if (!enabled) out.push("公众号：自动放草稿未开启（config/publish.json）");
  else if (row?.status === "drafted") {
    const delivery = wechatDelivery();
    out.push(`公众号：✅ 已放进草稿箱「${row.title}」\n→ 周一至周五 ${delivery.sendAt}（${delivery.timezone}）打开「订阅号助手」→ 发表 → 草稿箱，检查并发表并开启群发通知`);
  }
  else if (row?.status === "skipped") out.push(`公众号：⏭ ${row.lastError ?? "跳过"}`);
  else if (row?.status === "failed") out.push(`公众号：❌ 放草稿失败（已试 ${row.attempts} 次）\n${(row.lastError ?? "").split("\n").slice(0, 2).join("\n")}`);
  else out.push("公众号：⏳ 还没放草稿（下一轮 tick 会处理）");
  if ("stories" in ed) {
    if (!ed.overview) out.push("", ed.topic + " · 专科②");
    for (const s of ed.stories) {
      if (s.heading) out.push("", s.heading);
      out.push(`[${s.n}] ${s.titleZh}`);
    }
    if (ed.health !== "complete") out.push("信源覆盖不完整");
  } else {
    out.push("", ed.lede, "");
    const line = (e: Entry, tag = "") => `[${e.n}] ${tag}${e.titleZh}（${e.avgScore}分）`;
    if (ed.headline) out.push(line(ed.headline, "头条｜"));
    for (const s of ed.sections) for (const e of s.entries) out.push(line(e, e.label === "补位" ? "补位｜" : ""));
    if (ed.flash.length) out.push("快讯：", ...ed.flash.map((e) => `[${e.n}] ${e.flashZh}`));
  }
  out.push("", "反馈直接回我：👍2 ／ 👎5 太水 ／ 3 改80 ／ 漏了 <链接> 说明");
  return out.join("\n");
}

export function brief(day: string): string {
  if (isSpecialty(day)) {
    if (!schedule(day).topic) return "";
    try { return renderBrief(day, readSpecialty(day)); }
    catch (err) { return `${usesThreePart(day) ? "三段式" : "专科②"} ${day} 暂无可用定稿。请检查 npm run status 和 ops/logs。\n${(err as Error).message}`; }
  }
  let ed: Edition | null = null;
  try { ed = readEdition(day); } catch { ed = null; }
  return renderBrief(day, ed);
}
