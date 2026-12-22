// 统一入口。所有阶段都可单独重跑，正式期与回放输出隔离。
import path from "node:path";
import { beijingDate } from "./lib/time.ts";
import { runCollect } from "./collect/index.ts";

const args = process.argv.slice(2);
// 显式输入按调用处解析，其他读写始终在专科目录。即使从 general 根目录直接调用也一样。
for (const name of ["--snapshot", "--baseline"]) {
  const i = args.indexOf(name);
  if (i !== -1 && args[i + 1]) args[i + 1] = path.resolve(args[i + 1]);
}
if (process.env.AIHOT_CONFIG_DIR) process.env.AIHOT_CONFIG_DIR = path.resolve(process.env.AIHOT_CONFIG_DIR);
process.chdir(path.resolve(import.meta.dirname, ".."));
const command = args[0];
const option = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const flag = (name: string): boolean => args.includes(name);

async function main(): Promise<void> {
  if (!command || command === "help") {
    console.log(`用法：
  node src/run.ts collect [--date YYYY-MM-DD] [--mode daily|backfill] [--source id1,id2]
  node src/run.ts validate [--three-part]
  node src/run.ts enrich  --from YYYY-MM-DD --to YYYY-MM-DD
  node src/run.ts daily   [--date YYYY-MM-DD] [--json]  (采集、判断、工作日输出纯文本，不外发)
  node src/run.ts judge   (--date YYYY-MM-DD | --week YYYY-MM-DD) [--offline] [--rejudge] [--briefs-only]
  node src/run.ts compose (--date YYYY-MM-DD | --week YYYY-MM-DD) [--replay] [--text]
  正式排期通过根目录 tick 或 daily 调用。三段式需指定 --date 和 --three-part，预处理用 daily --prepare-only，出刊用 daily 或 compose --production。
  node src/run.ts replay  --week YYYY-MM-DD [--source live|pilot] [--snapshot PATH] [--text]
  node src/run.ts probe-coverage --baseline PATH [--from YYYY-MM-DD --to YYYY-MM-DD]
  node src/run.ts faults
  node src/run.ts terms suggest|confirm|reject|status`);
    return;
  }
  if (command === "collect") {
    const date = option("--date") ?? beijingDate();
    const mode = (option("--mode") ?? "daily") as "daily" | "backfill";
    const sourceIds = option("--source")?.split(",").filter(Boolean);
    const { run } = await runCollect({ date, mode, sourceIds });
    console.log(JSON.stringify({ runId: run.runId, collectionDate: run.collectionDate, newItems: run.newItems, duplicates: run.duplicates, sources: run.sources.map((source) => ({ id: source.sourceId, status: source.status, parsed: source.parsed, dates: source.validDates, pages: source.pagination.pages, truncated: source.pagination.truncated, error: source.error })) }, null, 2));
    return;
  }
  if (command === "validate") {
    const { loadConfig } = await import("./lib/config.ts");
    const config = await loadConfig(flag("--three-part"));
    console.log(`配置校验通过；${config.sources.length} 个信源；configHash=${config.configHash}`);
    return;
  }
  const { runStage } = await import("./stages.ts");
  await runStage(command, { option, flag, args });
}

await main();
