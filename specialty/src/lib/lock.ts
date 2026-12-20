// 单机写锁：记录持有者 pid/host，验证存活；不能仅凭时间到期抢锁。
import { hostname } from "node:os";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ensureDir } from "./fsx.ts";

export interface LockInfo {
  name: string;
  pid: number;
  host: string;
  startedAt: string;
  command: string;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function acquireLock(dir: string, name: string, command: string): Promise<{ release: () => Promise<void>; info: LockInfo; stale?: string }> {
  await ensureDir(dir);
  const lockPath = path.join(dir, `${name}.lock`);
  const info: LockInfo = { name, pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), command };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(lockPath, JSON.stringify(info, null, 2), { flag: "wx" });
      return {
        info,
        release: async () => {
          try {
            const current = JSON.parse(await readFile(lockPath, "utf8")) as LockInfo;
            if (current.pid === info.pid && current.host === info.host) await rm(lockPath, { force: true });
          } catch {
            /* 已被清理 */
          }
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = JSON.parse(await readFile(lockPath, "utf8")) as LockInfo;
      const sameHost = existing.host === info.host;
      if (sameHost && !alive(existing.pid)) {
        const stalePath = path.join(dir, `${name}.stale-${Date.now()}.lock`);
        await rename(lockPath, stalePath);
        continue;
      }
      throw new Error(`锁被占用：${name} 由 ${existing.host}/${existing.pid} 自 ${existing.startedAt} 持有（${existing.command}）。确认无并发运行后清理 ${lockPath}`);
    }
  }
  throw new Error(`无法获取锁 ${name}`);
}

/** 测试用：写入一个指定 pid 的锁。 */
export async function writeTestLock(dir: string, name: string, info: LockInfo): Promise<string> {
  await ensureDir(dir);
  const lockPath = path.join(dir, `${name}.lock`);
  await writeFile(lockPath, JSON.stringify(info, null, 2), { flag: "wx" });
  return lockPath;
}
