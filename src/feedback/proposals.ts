// “待你决定”：需要 ZL 拍板的事项（D-008）。每项有编号 P1、P2…，出现在日报邮件里；ZL 回“同意 P1 / 不同意 P2”。
// 登记表 data/state/proposals.json（状态会变）；ZL 的每次表态另记 data/feedback/decisions.jsonl（只追加）。
// 事项由程序（评测、每周编辑建议）或编码 agent 按 key 登记，同一个 key 只登记一次，重复登记只更新说明。
// 落地：apply.kind = replace_file 的（例如换提示词），tick 在部署窗口外自动落地；manual 的由编码 agent 落地后标记。
import { appendJsonl, readJson, readJsonl, writeJson } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";

export type ProposalStatus = "open" | "accepted" | "rejected" | "applied" | "withdrawn";
export type ApplySpec =
  | { kind: "replace_file"; from: string; to: string }
  | { kind: "manual" };

export interface Proposal {
  id: string;
  key: string;
  title: string;
  /** 给 ZL 看的说明，每行一句，含关键数字。 */
  detail: string[];
  createdAt: string;
  status: ProposalStatus;
  apply: ApplySpec;
  /** 落地时追加到 docs/DECISIONS.md 的一句话（没有就用标题）。 */
  decision?: string;
  decidedAt?: string;
  decidedNote?: string;
  appliedAt?: string;
  appliedNote?: string;
}

export interface DecisionRow { at: string; id: string; verdict: "accept" | "reject"; note?: string; origin: "email" | "cli"; messageId?: string }

interface Registry { next: number; items: Proposal[] }

const file = () => paths.state("proposals.json");
const load = (): Registry => readJson<Registry>(file(), { next: 1, items: [] });
const save = (r: Registry) => writeJson(file(), r);

export const allProposals = (): Proposal[] => load().items;
export const openProposals = (): Proposal[] => load().items.filter((p) => p.status === "open");
export const findProposal = (id: string): Proposal | undefined => load().items.find((p) => p.id.toUpperCase() === id.toUpperCase());

/** 登记一项；同 key 已有且仍待决定时只更新说明；已决定过的不重开（返回原项）。 */
export function upsertProposal(input: { key: string; title: string; detail: string[]; apply?: ApplySpec; decision?: string }, now = new Date()): Proposal {
  const reg = load();
  const hit = reg.items.find((p) => p.key === input.key);
  if (hit) {
    if (hit.status === "open") {
      Object.assign(hit, { title: input.title, detail: input.detail, apply: input.apply ?? hit.apply, decision: input.decision ?? hit.decision });
      save(reg);
    }
    return hit;
  }
  const p: Proposal = {
    id: `P${reg.next}`, key: input.key, title: input.title, detail: input.detail, createdAt: now.toISOString(),
    status: "open", apply: input.apply ?? { kind: "manual" }, ...(input.decision ? { decision: input.decision } : {}),
  };
  reg.next += 1;
  reg.items.push(p);
  save(reg);
  return p;
}

/** 记下 ZL 的表态。只对“待决定”的项生效；返回给回执用的一句话。 */
export function decide(id: string, verdict: DecisionRow["verdict"], meta: { note?: string; origin: DecisionRow["origin"]; messageId?: string }, now = new Date()): string {
  const reg = load();
  const p = reg.items.find((x) => x.id.toUpperCase() === id.toUpperCase());
  if (!p) return `没有 ${id.toUpperCase()} 这一项`;
  if (p.status !== "open") return `${p.id} 已经${STATUS_TEXT[p.status]}，这次的回复没有改变它`;
  appendJsonl(paths.decisions, [{ at: now.toISOString(), id: p.id, verdict, ...(meta.note ? { note: meta.note } : {}), origin: meta.origin, ...(meta.messageId ? { messageId: meta.messageId } : {}) } satisfies DecisionRow]);
  p.status = verdict === "accept" ? "accepted" : "rejected";
  p.decidedAt = now.toISOString();
  if (meta.note) p.decidedNote = meta.note;
  save(reg);
  return `${p.id}「${p.title}」：${verdict === "accept" ? "同意，下一次运行时落地" : "不同意，已关闭"}`;
}

export function markApplied(id: string, note: string, now = new Date()): Proposal {
  const reg = load();
  const p = reg.items.find((x) => x.id.toUpperCase() === id.toUpperCase());
  if (!p) throw new Error(`没有 ${id}`);
  if (p.status !== "accepted") throw new Error(`${p.id} 的状态是“${STATUS_TEXT[p.status]}”，只有已同意的才能标记落地`);
  p.status = "applied";
  p.appliedAt = now.toISOString();
  p.appliedNote = note;
  save(reg);
  return p;
}

export function withdraw(id: string, note: string): Proposal {
  const reg = load();
  const p = reg.items.find((x) => x.id.toUpperCase() === id.toUpperCase());
  if (!p) throw new Error(`没有 ${id}`);
  if (p.status !== "open") throw new Error(`${p.id} 已经${STATUS_TEXT[p.status]}`);
  p.status = "withdrawn";
  p.appliedNote = note;
  save(reg);
  return p;
}

export const STATUS_TEXT: Record<ProposalStatus, string> = { open: "待决定", accepted: "同意、待落地", rejected: "不同意", applied: "已落地", withdrawn: "已撤回" };

/** since 之后有变化的事项（给日报邮件开头的回执用）。 */
export function changedSince(since: string | undefined): Proposal[] {
  return load().items.filter((p) => (p.decidedAt && (!since || p.decidedAt > since)) || (p.appliedAt && (!since || p.appliedAt > since)));
}

export const recentDecisions = (since?: string): DecisionRow[] => readJsonl<DecisionRow>(paths.decisions).filter((d) => !since || d.at > since);
