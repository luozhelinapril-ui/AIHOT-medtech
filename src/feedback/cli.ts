// 反馈命令：把 ZL 的判断追加到 data/feedback/judgments.jsonl（只追加）。
// 微信里由 Hermes 把“👍2 / 👎5 太水 / 3 改80 / 漏了 <链接>”翻译成下面的命令；本机也可以手动用。
//   npm run -s feedback -- up 2 [--day 2026-10-26] [--note "说明"] [--origin wechat]
//   npm run -s feedback -- down 5 --note "太水"
//   npm run -s feedback -- rescore 3 80
//   npm run -s feedback -- missed https://... --note "说明"
//   npm run -s feedback -- recent            最近 10 条反馈
import type { Edition, Entry } from "../compose/index.ts";
import { appendJsonl, readJsonl } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";
import { addDays } from "../lib/time.ts";
import { shortHash } from "../lib/ids.ts";
import type { FeedbackEvent, Item, Judgment } from "../lib/types.ts";
import { isSpecialty, readSpecialty } from "../lib/specialty.ts";
import { readEdition } from "../publish/index.ts";

export function entriesOf(ed: Edition): Entry[] {
  return [...(ed.headline ? [ed.headline] : []), ...ed.sections.flatMap((s) => s.entries), ...ed.flash];
}

/** 按链接在最近几天的原始归档和判断里找这条（用来补标题和分数）。 */
function findByUrl(url: string, day: string, days = 7): { item?: Item; j?: Judgment } {
  const norm = (u: string) => u.trim().replace(/[?#].*$/, "").replace(/\/$/, "").toLowerCase();
  const target = norm(url);
  for (let i = 0; i < days; i++) {
    const d = addDays(day, -i);
    const item = readJsonl<Item>(paths.dayFile("raw", d)).find((x) => norm(x.url) === target || norm(x.canonicalUrl ?? "") === target);
    if (item) {
      for (let k = 0; k < days; k++) {
        const j = readJsonl<Judgment>(paths.dayFile("judged", addDays(day, -k))).filter((x) => x.itemId === item.id).pop();
        if (j) return { item, j };
      }
      return { item };
    }
  }
  return {};
}

export interface FeedbackInput {
  action: "up" | "down" | "rescore" | "missed";
  day: string;
  n?: number;
  url?: string;
  score?: number;
  note?: string;
  origin?: FeedbackEvent["origin"];
}

export function recordFeedback(input: FeedbackInput, now = new Date()): FeedbackEvent {
  const { action, day } = input;
  let ev: FeedbackEvent;
  const ts = now.toISOString();
  const base = { timestamp: ts, action, note: input.note?.trim() || undefined, origin: input.origin ?? "cli" } as const;
  if (action === "missed") {
    if (!input.url || !/^https?:\/\//.test(input.url)) throw new Error("“漏了”需要一个 http(s) 链接");
    const { item, j } = findByUrl(input.url, day);
    ev = {
      ...base, eventId: shortHash(`${ts}|missed|${input.url}`), url: input.url, itemId: item?.id,
      snapshot: item ? { avgScore: j?.avgScore, selected: false, titleZh: j?.writing?.titleZh ?? item.title } : undefined,
    };
  } else {
    if (!input.n) throw new Error("需要条目编号（日报里的 [n]）");
    const entries = isSpecialty(day) ? readSpecialty(day).stories : entriesOf(readEdition(day));
    const e = entries.find((x) => x.n === input.n);
    if (!e) throw new Error(`第 ${day} 期没有编号 [${input.n}]（本期编号：${entries.map((x) => x.n).join("、")}）`);
    if (action === "rescore" && (input.score === undefined || !(input.score >= 0 && input.score <= 100))) throw new Error("改分需要 0–100 的分数");
    ev = {
      ...base, eventId: shortHash(`${ts}|${action}|${e.itemId}`), itemId: e.itemId, url: e.url,
      score: action === "rescore" ? input.score : undefined,
      snapshot: { avgScore: e.avgScore, selected: true, titleZh: e.titleZh },
    };
  }
  appendJsonl(paths.feedback, [JSON.parse(JSON.stringify(ev))]);
  return ev;
}

export function describeFeedback(ev: FeedbackEvent): string {
  const t = ev.snapshot?.titleZh ? `「${ev.snapshot.titleZh}」` : ev.url ?? ev.itemId ?? "";
  const what = { up: "👍 值得看", down: "👎 不值得进日报", rescore: `改分：${ev.snapshot?.avgScore ?? "?"} → ${ev.score}`, missed: "漏了，应该入选" }[ev.action as "up"] ?? ev.action;
  return `已记录：${t} ${what}${ev.note ? `（${ev.note}）` : ""}`;
}

export function recentFeedback(limit = 10): string {
  const rows = readJsonl<FeedbackEvent>(paths.feedback).slice(-limit);
  if (rows.length === 0) return "还没有反馈记录。";
  return rows.map((e) => `${e.timestamp.slice(0, 16).replace("T", " ")}Z ${describeFeedback(e).replace(/^已记录：/, "")}`).join("\n");
}
