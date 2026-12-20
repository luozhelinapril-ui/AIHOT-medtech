// 简单日志：打印到终端，同时写入 ops/logs/YYYY-MM-DD.log（不进 git）。
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { paths } from "./paths.ts";
import { bjDay } from "./time.ts";

function write(level: string, msg: string) {
  const line = `${new Date().toISOString()} ${level} ${msg}`;
  (level === "ERROR" ? console.error : console.log)(line);
  try {
    mkdirSync(paths.logs, { recursive: true });
    appendFileSync(join(paths.logs, `${bjDay()}.log`), line + "\n");
  } catch {
    // 日志写不进去不影响主流程
  }
}

export const log = {
  info: (m: string) => write("INFO", m),
  warn: (m: string) => write("WARN", m),
  error: (m: string) => write("ERROR", m),
};
