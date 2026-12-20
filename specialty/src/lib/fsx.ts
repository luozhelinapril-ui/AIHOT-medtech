// 文件与哈希工具：所有阶段共用的原子写、JSONL 读取、稳定序列化。
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
export const shortHash = (value: string | Uint8Array): string => sha256(value).slice(0, 16);

/** 稳定序列化：对象键递归排序，保证相同内容得到相同哈希。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

export async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

export async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}

export async function readJsonIfExists<T>(file: string): Promise<T | undefined> {
  try {
    return await readJson<T>(file);
  } catch {
    return undefined;
  }
}

/** 原子写：先写同目录临时文件再 rename，读者永远看不到半份文件。 */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

export async function writeTextAtomic(file: string, value: string): Promise<void> {
  await ensureDir(path.dirname(file));
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temp, value);
  await rename(temp, file);
}

/** 只追加：调用方负责幂等（先用已有 ID 去重）。 */
export async function appendJsonl(file: string, records: unknown[]): Promise<void> {
  if (!records.length) return;
  await ensureDir(path.dirname(file));
  await appendFile(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
}

/**
 * 读取一个 JSONL 目录树（file 或递归目录）。
 * 尾部损坏行不静默丢弃：返回 badLines，调用方写入恢复记录。
 */
export async function readJsonlTree(target: string): Promise<{ records: any[]; files: string[]; badLines: Array<{ file: string; line: number; error: string }> }> {
  const { readdir } = await import("node:fs/promises");
  const files: string[] = [];
  async function walk(current: string): Promise<void> {
    let info;
    try {
      info = await stat(current);
    } catch {
      return;
    }
    if (info.isFile()) {
      if (current.endsWith(".jsonl")) files.push(current);
      return;
    }
    for (const entry of await readdir(current)) await walk(path.join(current, entry));
  }
  await walk(target);
  files.sort();
  const records: any[] = [];
  const badLines: Array<{ file: string; line: number; error: string }> = [];
  for (const file of files) {
    const text = await readFile(file, "utf8");
    text.split("\n").forEach((line, index) => {
      if (!line.trim()) return;
      try {
        records.push(JSON.parse(line));
      } catch (error) {
        badLines.push({ file, line: index + 1, error: String(error) });
      }
    });
  }
  return { records, files, badLines };
}

/** 目录内容清单哈希：用于冻结输入与回归比对。 */
export async function treeHash(dir: string): Promise<{ hash: string; files: Array<{ path: string; hash: string }> }> {
  const { readdir } = await import("node:fs/promises");
  const entries: Array<{ path: string; hash: string }> = [];
  async function walk(current: string): Promise<void> {
    let info;
    try {
      info = await stat(current);
    } catch {
      return;
    }
    if (info.isFile()) {
      entries.push({ path: path.relative(dir, current), hash: sha256(await readFile(current)) });
      return;
    }
    for (const entry of (await readdir(current)).sort()) await walk(path.join(current, entry));
  }
  await walk(dir);
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return { hash: sha256(stableStringify(entries)), files: entries };
}

export function beijingNow(now = new Date()): string {
  return new Date(now.getTime() + 8 * 3600_000).toISOString().replace("Z", "+08:00");
}
