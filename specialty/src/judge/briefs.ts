// 短稿属于 judge。只处理已经双评通过且被选入主读的稿件，不改变入选资格。
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ReaderBrief } from "../lib/types.ts";
import type { LoadedConfig } from "../lib/config.ts";
import { appendJsonl, sha256 } from "../lib/fsx.ts";
import { briefInput, briefKey, conciseCopy, type BriefRecord } from "../lib/brief.ts";
import type { BuildResult } from "../compose/index.ts";
import { briefErrors } from "./brief-check.ts";
import { writeDepthBrief } from "./depth.ts";
import { ModelClient, ModelError } from "./model.ts";

export { briefErrors } from "./brief-check.ts";

type Copy = Pick<ReaderBrief, "title" | "body">;
function isCopy(value: unknown): value is Copy {
  return !!value && typeof (value as Copy).title === "string" && typeof (value as Copy).body === "string";
}

export async function judgeBriefs(week: string, result: BuildResult, config: LoadedConfig,
  options: { offline?: boolean; maxCalls?: number } = {}) {
  const prompt = config.depthPrompts?.write ?? await readFile("prompts/mobile-brief.md", "utf8");
  const promptHash = sha256(prompt);
  const budget = config.selection.budget;
  const client = new ModelClient({ models: config.models, offline: options.offline, maxCallsPerDay: options.maxCalls,
    budget: { ...budget, maxOutputTokens: budget.briefOutputTokens } });
  const summary = { written: 0, existing: 0, calls: 0, cacheHits: 0, fallback: [] as Array<{ itemId: string; reasons: string[] }> };
  const candidates = new Map(result.candidates.map(c => [c.itemId, c]));
  const limits = config.selection.report.mobile;
  for (const edition of result.editions) {
    const items = new Map(edition.items.map(item => [item.itemId, item]));
    const ids = edition.briefCandidateIds ?? edition.highlightIds ?? [];
    for (const id of new Set(edition.layout === "three-part" ? ids : ids.slice(0, limits.maxHighlights))) {
      const item = items.get(id);
      if (!item) continue;
      if (limits.depth ? result.verifiedIds?.has(id) : item.brief?.mode === "judged" && item.brief.promptHash === promptHash) {
        summary.existing++;
        continue;
      }
      const candidate = candidates.get(item.itemId);
      if (!candidate?.accepted || !candidate.raw || !candidate.judgment.evidenceSupported) {
        summary.fallback.push({ itemId: item.itemId, reasons: ["缺少可核实的原文"] });
        continue;
      }
      try {
        if (limits.depth) {
          const ctx = result.depthContexts?.get(id);
          const reasons = ctx ? await writeDepthBrief(week, item, candidate, ctx, config, client, summary) : ["缺少可供核验的来源"];
          if (reasons.length) summary.fallback.push({ itemId: id, reasons });
          continue;
        }
        const response = await client.callJson("write", prompt, briefInput(item, limits), isCopy);
        if (response.cacheHit) summary.cacheHits++;
        else summary.calls++;
        const brief: ReaderBrief = { ...conciseCopy(response.data, item, limits), mode: "judged", promptHash };
        const reasons = briefErrors(item, candidate, brief, config);
        if (reasons.length) {
          summary.fallback.push({ itemId: item.itemId, reasons });
          continue;
        }
        const record: BriefRecord = { itemId: item.itemId, inputHash: briefKey(item, limits), promptHash,
          model: response.model, brief };
        await appendJsonl(path.join("data", "briefs", week, "briefs.jsonl"), [record]);
        summary.written++;
      } catch (error) {
        if (!(error instanceof ModelError)) throw error;
        summary.fallback.push({ itemId: item.itemId, reasons: [error.code] });
      }
    }
  }
  return summary;
}
