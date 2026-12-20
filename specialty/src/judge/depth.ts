// 只在 judge 执行。两次调用共用全局预算和幂等缓存。校对单独读取原始编号段落。
import path from "node:path";
import type { Candidate } from "../compose/index.ts";
import type { EditionItem, ReaderBrief } from "../lib/types.ts";
import type { LoadedConfig } from "../lib/config.ts";
import { appendJsonl } from "../lib/fsx.ts";
import { publishable, spaced, type BriefRecord } from "../lib/brief.ts";
import { ModelClient } from "./model.ts";
import { briefErrors } from "./brief-check.ts";
import { reviewInput } from "./review-input.ts";
import { claimErrors, depthErrors, preflightErrors, reviewDigest, type DepthContext } from "./depth-evidence.ts";

type Draft = { title: string; paragraphs: string[] };
type Result = { ok: boolean; titleRefs: number[]; paragraphRefs: number[][]; reason: string };
function validDraft(value: unknown): value is Draft {
  const v = value as Draft;
  return typeof v?.title === "string" && Array.isArray(v.paragraphs) && v.paragraphs.every(p => typeof p === "string");
}
export function validReview(value: unknown): value is Result {
  const v = value as Result;
  const ids = (a: unknown) => Array.isArray(a) && a.every(Number.isInteger);
  return typeof v?.ok === "boolean" && typeof v.reason === "string" &&
    (!v.ok || (ids(v.titleRefs) && Array.isArray(v.paragraphRefs) && v.paragraphRefs.every(ids)));
}

// 只接受本次请求实际提供的原句。部分模型按句而非按段返回引文，先逐句验证再合并。
export function reviewReferences(ctx: DepthContext, result: Result, paragraphs: string[],
  visible: ReadonlySet<number>): { refs: number[][] } | { error: string } {
  if (!result.ok) return { error: result.reason || "校对未通过，删除无依据的表述" };
  const refs = [result.titleRefs, ...result.paragraphRefs];
  if (refs.some(ids => !ids.length || ids.some(id => !visible.has(id) || !ctx.lines[id - 1]))) {
    return { error: "校对引文未出现在本轮提供的材料里" };
  }
  if (paragraphs.length === 1 && refs.length > 2) {
    const sentences = paragraphs[0].split(/(?<=[。！？])/).filter(Boolean);
    if (sentences.length === refs.length - 1 && sentences.every((sentence, i) =>
      !claimErrors(sentence, refs[i + 1].map(id => ctx.lines[id - 1]), ctx.primary?.facts).length)) {
      return { refs: [refs[0], [...new Set(refs.slice(1).flat())]] };
    }
  }
  return refs.length === paragraphs.length + 1 ? { refs } : { error: "标题或正文缺少分段依据" };
}

type Packet = ReturnType<typeof reviewInput>;
type Spend = { calls: number; cacheHits: number };

export async function verifyDraft(item: EditionItem, candidate: Candidate, ctx: DepthContext, config: LoadedConfig,
  client: ModelClient, summary: Spend, draft: Draft, packet: Packet) {
  const { title, paragraphs } = draft;
  const check = await client.callJson("score", config.depthPrompts!.check, packet.input, validReview, "verify");
  if (check.cacheHit) summary.cacheHits++;
  else summary.calls++;
  const result = reviewReferences(ctx, check.data, paragraphs, packet.ids);
  if ("error" in result) return { errors: [result.error], misplaced: false };
  const { refs } = result;
  const { primary } = ctx;
  const brief: ReaderBrief = { title, body: paragraphs.join(""), mode: "judged", promptHash: config.hashes.depthPrompts,
    review: { role: ctx.role, model: check.model, paragraphs, refs,
      digest: reviewDigest(ctx.key, title, paragraphs, refs),
      primary: primary && { url: primary.url, label: primary.label, checkedAt: primary.checkedAt, corrects: primary.corrects } } };
  const errors = depthErrors(item, candidate, brief, ctx, config);
  if (!errors.length) return { brief, errors, misplaced: false };
  // 所需数据已在其他段的引文中时，仅用于判断是否需要重新定位。禁止合并跨段引文直接放行。
  const cited = [...new Set(refs.flat())].map(id => ctx.lines[id - 1]);
  const misplaced = [title, ...paragraphs].every(s => !claimErrors(s, cited, primary?.facts).length);
  return { errors, misplaced };
}

export async function writeDepthBrief(week: string, item: EditionItem, candidate: Candidate, ctx: DepthContext, config: LoadedConfig,
  client: ModelClient, summary: { written: number; calls: number; cacheHits: number }) {
  const mobile = config.selection.report.mobile;
  const prompts = config.depthPrompts!;

  // 写稿从已经双评的事实和核对资料取材，校对独立读取原文，避免把初稿当证据。
  const input = {
    标题线索: item.title, 类型: item.eventType, 登记状态: item.registryStatus,
    研究地点: item.studyCountries?.length ? item.studyCountries : undefined,
    材料: ctx.primary?.corrects ? [candidate.title, candidate.summary] : [item.summary, candidate.evidence],
    核对资料: ctx.primary?.facts,
    篇幅: prompts.format[ctx.role].replace("{target}", String(ctx.target)).replace("{limit}", String(ctx.limit))
  };
  let reasons: string[] = [];
  let previous: Draft | undefined;
  let full = false;
  for (let attempt = 0; attempt < mobile.depth!.draftAttempts; attempt++) {
    const correction = reasons.length ? reasons.join("。") : undefined;
    const request = previous ? { 待精简: previous, 核对资料: input.核对资料, 篇幅: input.篇幅, correction }
      : { ...input, 材料: attempt && ctx.primary && !ctx.primary.corrects ? undefined : input.材料, correction };
    const draft = await client.callJson("write", prompts.write, JSON.stringify(request), validDraft, "write");
    previous = undefined;
    if (draft.cacheHit) summary.cacheHits++;
    else summary.calls++;
    const title = spaced(draft.data.title.trim().replace(/。$/, ""));
    const paragraphs = draft.data.paragraphs.map(s => spaced(s.trim())).filter(Boolean);
    const body = paragraphs.join("");
    if (!publishable({ title, body }, { ...mobile, totalChars: ctx.limit })) {
      previous = { title, paragraphs };
      reasons = [prompts.format.compress, `标题上限${mobile.titleChars}字符，全文目标${ctx.target}字符。`];
      continue;
    }
    reasons = briefErrors(item, candidate, { title, body }, config, ctx.primary?.facts);
    if (reasons.length) {
      if (!item.registryStatus) {
        previous = { title, paragraphs };
        reasons.push(prompts.format.compress);
      }
      continue;
    }
    reasons = preflightErrors(item, [title, ...paragraphs], ctx);
    if (reasons.length) continue;
    const copy = { title, paragraphs };
    const legacy = reviewInput(ctx, candidate, copy);
    const limits = config.selection.budget.reviewContext;
    const packet = !limits || await client.hasRequest("score", prompts.check, legacy.input)
      ? legacy : reviewInput(ctx, candidate, copy, limits, full);
    let verdict = await verifyDraft(item, candidate, ctx, config, client, summary, copy, packet);
    if (verdict.misplaced && packet !== legacy && attempt + 1 < mobile.depth!.draftAttempts) {
      // 引文错位只重核原稿，计入同一个重试上限。即使复核失败也不跨段借数字。
      attempt++;
      verdict = await verifyDraft(item, candidate, ctx, config, client, summary, copy, legacy);
    }
    if (!verdict.brief) {
      reasons = verdict.errors;
      full = true;
      continue;
    }
    const brief = verdict.brief;
    const record: BriefRecord = { itemId: item.itemId, inputHash: ctx.key, promptHash: config.hashes.depthPrompts, model: draft.model, brief };
    await appendJsonl(path.join("data", "briefs", week, "briefs.jsonl"), [record]);
    summary.written++;
    return [];
  }
  return reasons;
}
