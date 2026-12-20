// 开发记录：每完成一波，记一两句话（data/notes/changes.jsonl，只追加），下一封日报邮件的“系统状况”里列出。
//   npm run note -- W3.2 "邮件末尾加了系统状况"
import { appendJsonl, readJsonl } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";

export interface ChangeNote { at: string; wave: string; text: string }

export function addNote(wave: string, text: string, now = new Date()): ChangeNote {
  if (!wave.trim() || !text.trim()) throw new Error("用法：note <波次> <一两句说明>");
  const row: ChangeNote = { at: now.toISOString(), wave: wave.trim(), text: text.trim() };
  appendJsonl(paths.notes, [row]);
  return row;
}

/** since 之后的记录（不含 since 本身）；since 为空时取最近 limit 条。 */
export function notesSince(since: string | undefined, limit = 5): ChangeNote[] {
  const rows = readJsonl<ChangeNote>(paths.notes);
  return (since ? rows.filter((r) => r.at > since) : rows).slice(-limit);
}
