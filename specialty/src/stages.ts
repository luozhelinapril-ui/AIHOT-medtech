// 后续阶段的命令分发：enrich / judge / compose / replay / probe / faults / terms。
import path from "node:path";
import { readdir } from "node:fs/promises";
import { appendJsonl, writeJsonAtomic } from "./lib/fsx.ts";
import { loadConfig } from "./lib/config.ts";
import { runEnrich } from "./enrich/index.ts";
import { judgeBriefs } from "./judge/briefs.ts";
import { runJudge } from "./judge/index.ts";
import { buildEditions, publishLive, publishReplay } from "./compose/index.ts";
import { readerText } from "./compose/reader.ts";
import { runProbe } from "./probe/index.ts";
import { runFaults } from "./faults/index.ts";
import { buildLedger, confirmSuggestion, suggestTerms, termStatus } from "./terms/index.ts";
import { addDays, beijingDate, dayOfWeek } from "./lib/time.ts";
import { needsJudgment } from "./compose/daily.ts";
import { readAllRaw, runCollect } from "./collect/index.ts";
import { inferItemEventType, selectionTrack } from "./judge/prefilter.ts";
import { acquireLock } from "./lib/lock.ts";

export interface StageArgs {
  option: (name: string) => string | undefined;
  flag: (name: string) => boolean;
  args: string[];
}

const requireOption = (option: (name: string) => string | undefined, name: string): string => {
  const value = option(name);
  if (!value) throw new Error(`缺少参数 ${name}`);
  return value;
};

export async function runStage(command: string, args: StageArgs): Promise<void> {
  if (args.flag("--three-part")) {
    const preview = command === "judge" && args.flag("--briefs-only") && !args.flag("--production");
    const prepare = command === "daily" && args.flag("--prepare-only");
    const publish = (command === "daily" || command === "compose") && args.flag("--production");
    if (!args.option("--date") || args.flag("--replay") || !(preview || prepare || publish)) {
      throw new Error("三段式只允许指定日期的样稿核验、预处理或显式正式出刊");
    }
  }
  if (command === "enrich") {
    const from = args.option("--from") ?? addDays(beijingDate(), -7);
    const to = args.option("--to") ?? beijingDate();
    const result = await runEnrich(from, to);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === "judge" || command === "compose" || command === "daily") {
    const date = args.option("--date") ?? (command === "daily" ? beijingDate() : undefined);
    if (args.flag("--date") && !args.option("--date")) throw new Error("--date 缺少日期");
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || addDays(date, 0) !== date)) throw new Error("日期无效");
    const dow = date ? dayOfWeek(date) : 1;
    const weekend = dow === 0 || dow === 6;
    const week = date ? addDays(date, dow === 6 ? 2 : 1 - dow) : requireOption(args.option, "--week");
    if (dayOfWeek(week) !== 1 || (args.option("--week") && args.option("--week") !== week)) throw new Error("需指定相应的周一");
    if (weekend && command === "compose") throw new Error("周末仅采集和判断，周一补录");
    const config = await loadConfig(args.flag("--three-part"));
    const replay = args.flag("--replay");
    const text = command === "daily" ? !weekend && !args.flag("--json") : command === "compose" && args.flag("--text");
    const progress = command === "daily" && !weekend ? console.error : console.log;
    const source = args.option("--source") ?? (replay && !date ? "pilot" : "live");
    if (source !== "live" && source !== "pilot") throw new Error("无效输入源");
    if (!replay && source === "pilot") throw new Error("历史快照仅可回放");
    if (command === "daily" && (replay || args.flag("--offline"))) throw new Error("daily 会执行采集，请使用 judge --offline 或 replay 离线回放");
    const prepare = args.flag("--prepare-only");
    const production = args.flag("--production");
    if (prepare && command !== "daily") throw new Error("预处理仅用于 daily");
    if (production && (!date || replay || source !== "live" || prepare || command === "judge")) throw new Error("正式出刊需要单日 live 输入");
    const startedAt = new Date().toISOString();
    const log = async (status: string, payload: Record<string, unknown>) => {
      if (!replay && command !== "judge") await appendJsonl(path.join("data", "state", "runs", week + ".jsonl"),
        [{ command, date, week, startedAt, endedAt: new Date().toISOString(), status, deliveredAt: null, ...payload }]);
    };
    let lock;
    try {
      if (!replay) lock = await acquireLock("data/state/locks", "compose", `${command} ${date ?? week}`);
      if (command === "daily" && date) {
        const { run } = await runCollect({ date, mode: "daily" });
        progress(JSON.stringify({ runId: run.runId, newItems: run.newItems }));
        const enriched = await runEnrich(addDays(date, -config.calendar.window.days), date, undefined,
          item => needsJudgment(item, date, config) && selectionTrack(inferItemEventType(item)) === "commercial"
            && item.sourceType !== "regulatory_database");
        progress(JSON.stringify({ enriched }));
      }
      if (command !== "compose") {
        const itemIds = date ? new Set((await readAllRaw()).items.filter(item => needsJudgment(item, date, config)).map(item => item.id)) : undefined;
        const maxCalls = args.option("--max-calls") ? Number(args.option("--max-calls")) : undefined;
        if (maxCalls !== undefined && (!Number.isInteger(maxCalls) || maxCalls < 0)) throw new Error("调用上限无效");
        const briefsOnly = command === "judge" && args.flag("--briefs-only");
        const summary = briefsOnly ? undefined : await runJudge({ week, itemIds, singleTopic: true, offline: args.flag("--offline"), structure: args.flag("--structure"), rejudge: args.flag("--rejudge"), maxCalls });
        if (!weekend && !replay && source === "live") {
          const plan = await buildEditions({ week, config, issueDate: date, source, replay: false });
          const briefs = await judgeBriefs(week, plan, config, { offline: args.flag("--offline"), maxCalls });
          progress(JSON.stringify({ briefs }));
        }
        if (summary) progress(JSON.stringify(summary, null, 2));
        if (weekend || command === "judge" || prepare) {
          await log("collected", { summary });
          return;
        }
      }
      const result = await buildEditions({ week, config, issueDate: date, source, replay, production });
      if (production && (result.editions.length !== 1 || !result.editions[0].highlightIds?.length)) {
        throw new Error("专科日报暂无通过核验的精选，未写入出版记忆");
      }
      const dirs = replay ? [await publishReplay(result, config, week)] : await publishLive(result, config);
      const output = { runId: result.runId, inputHash: result.inputHash, source, editions: result.editions.map((edition) => ({ issueId: edition.issueId, body: edition.layout === "three-part" ? edition.highlightIds!.length - edition.flash.length : edition.items.length, highlights: edition.highlightIds?.length, flash: edition.flash.length, contentStatus: edition.contentStatus, healthStatus: edition.healthStatus })), dirs };
      await log("generated", output);
      // 只在整期归档和出版记忆均提交后交接，重试沿用同一修订。
      if (production) await writeJsonAtomic(path.join("data", "state", "issues", date + ".json"),
        { dir: path.basename(dirs[0]), issueId: result.editions[0].issueId });
      if (text) process.stdout.write(readerText(result.editions));
      else console.log(JSON.stringify(output, null, 2));
    } catch (error) {
      await log("failed", { error: error instanceof Error ? error.name : "unknown" });
      throw error;
    } finally { await lock?.release(); }
    return;
  }
  if (command === "replay") {
    const week = requireOption(args.option, "--week");
    const config = await loadConfig();
    const snapshot = args.option("--snapshot");
    if (snapshot && !(await readdir(path.join(snapshot, "data", "judged", week))).length) throw new Error("快照中缺少当周判断");
    const explicit = args.option("--source") as "live" | "pilot" | undefined;
    // 默认优先冻结的 pilot 输入：replay 的意义是复现当时可见的快照，而不是拿后来的归档重建。
    const pilotDir = path.join("daily-feed", "pilot", week);
    const pilotExists = (await readdir(pilotDir).catch(() => [] as string[])).some((file) => file.endsWith(".judged.json"));
    const effective = explicit ?? (!snapshot && pilotExists ? "pilot" : "live");
    if (dayOfWeek(week) !== 1 || !["live", "pilot"].includes(effective)) throw new Error("回放需指定周一与 live 或 pilot");
    const result = await buildEditions({ week, config, source: effective, replay: true, snapshot });
    const dir = await publishReplay(result, config, week);
    if (args.flag("--text")) process.stdout.write(readerText(result.editions));
    else console.log(JSON.stringify({ runId: result.runId, inputHash: result.inputHash, source: effective, dir, editions: result.editions.map((edition) => ({ issueId: edition.issueId, body: edition.layout === "three-part" ? edition.highlightIds!.length - edition.flash.length : edition.items.length, highlights: edition.highlightIds?.length, contentStatus: edition.contentStatus, healthStatus: edition.healthStatus })) }, null, 2));
    return;
  }
  if (command === "probe-coverage") {
    const baseline = requireOption(args.option, "--baseline");
    const from = args.option("--from") ?? "2026-12-01";
    const to = args.option("--to") ?? "2026-12-08";
    const { report, output } = await runProbe(baseline, from, to);
    console.log(JSON.stringify({ output, conclusion: report.conclusion, entries: report.entries.map((entry) => ({ index: entry.index, verdict: entry.verdict, hits: entry.collectedHits.length })) }, null, 2));
    return;
  }
  if (command === "faults") {
    const result = await runFaults();
    console.log(JSON.stringify({ output: result.output, passed: result.passed, failed: result.failed, cases: result.cases.map((entry) => ({ id: entry.id, passed: entry.passed, actual: entry.actual })) }, null, 2));
    return;
  }
  if (command === "terms") {
    const sub = args.args[1];
    if (sub === "ledger") {
      console.log(JSON.stringify(await buildLedger(), null, 2));
      return;
    }
    if (sub === "suggest") {
      const result = await suggestTerms();
      console.log(JSON.stringify({ output: result.output, count: result.suggestions.length, suggestions: result.suggestions.map((entry) => ({ id: entry.suggestionId, term: entry.term, kind: entry.kind, topic: entry.topicId, occurrences: entry.occurrences })) }, null, 2));
      return;
    }
    if (sub === "confirm" || sub === "reject") {
      const id = args.args[2];
      if (!id) throw new Error(`用法：node src/run.ts terms ${sub} <suggestionId>`);
      console.log(JSON.stringify(await confirmSuggestion(id, sub === "confirm"), null, 2));
      return;
    }
    if (sub === "status") {
      console.log(JSON.stringify(await termStatus(), null, 2));
      return;
    }
    throw new Error("用法：node src/run.ts terms ledger|suggest|confirm <id>|reject <id>|status");
  }
  throw new Error(`未知阶段 ${command}`);
}
