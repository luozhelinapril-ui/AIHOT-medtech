// 旧入口与 compose --date 使用相同的锁、原子发布和失败账本。
import { runStage } from "../src/stages.ts";
import { loadConfig } from "../src/lib/config.ts";
import { addDays, dayOfWeek } from "../src/lib/time.ts";

const [week, topic] = process.argv.slice(2);
const config = await loadConfig();
const weekday = Object.entries(config.calendar.weekdays).find(([, id]) => id === topic)?.[0];
if (!weekday || !week || dayOfWeek(week) !== 1) throw Error("需要周一日期和有效专题 ID");
const issueDate = addDays(week, Number(weekday) - 1);
await runStage("compose", {
  option: name => name === "--date" ? issueDate : undefined,
  flag: () => false, args: []
});
