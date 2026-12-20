// 按行 JSON：追加写、整文件读。归档与事件流都用它。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";

export function ensureDir(file: string) {
  mkdirSync(dirname(file), { recursive: true });
}

export function appendJsonl(file: string, rows: unknown[]) {
  if (rows.length === 0) return;
  ensureDir(file);
  appendFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const out: T[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // 半行（例如进程被中断时写了一半）跳过，不让整份归档读不了
    }
  }
  return out;
}

export function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** 先写临时文件再改名，避免写到一半留下坏文件。 */
export function writeJson(file: string, value: unknown) {
  ensureDir(file);
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

export function writeText(file: string, text: string) {
  ensureDir(file);
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

/** 整份重写一个 JSONL（用于可以重新生成的派生文件，例如评测样本）。 */
export function writeJsonl(file: string, rows: unknown[]) {
  writeText(file, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
}
