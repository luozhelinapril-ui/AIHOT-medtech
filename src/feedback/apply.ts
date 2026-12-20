// 落地 ZL 同意的事项（W6）。只自动落地机械的一类：apply.kind = replace_file（例如用评测过的候选提示词替换正式提示词）。
// - 北京时间 06:30–09:00（config/ops.json 的 freeze）不落地，免得影响出刊与人工群发。
// - 落地 = 复制文件 → docs/DECISIONS.md 追加一条（编号顺延）→ 标记已落地 → 开发记录 → 本地 git 提交这几个文件。
// - manual 的（加信源、改查询、换模型……）需要编码 agent 动手，保持“同意、待落地”，邮件里会一直显示。
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { log } from "../lib/log.ts";
import { paths } from "../lib/paths.ts";
import { bjClock, bjDay } from "../lib/time.ts";
import { loadOps } from "../ops/alerts.ts";
import { addNote } from "../ops/notes.ts";
import { allProposals, markApplied, type Proposal } from "./proposals.ts";

export function inFreeze(now = new Date()): boolean {
  const f = loadOps().freeze ?? { from: "06:30", to: "09:00" };
  const t = bjClock(now);
  return t >= f.from && t < f.to;
}

/** 在 docs/DECISIONS.md 末尾追加一条，编号接着最大的 D-xxx。返回新编号。 */
export function appendDecision(p: Proposal, now = new Date()): string {
  const file = join(paths.root, "docs", "DECISIONS.md");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "# 决策记录\n";
  const max = Math.max(0, ...[...text.matchAll(/D-(\d{3})/g)].map((m) => Number(m[1])));
  const id = `D-${String(max + 1).padStart(3, "0")}`;
  const day = bjDay(now);
  const body = `**${id} ${p.title}**（${p.id}，ZL ${p.decidedAt ? bjDay(new Date(p.decidedAt)) : day} 邮件同意，${day} 自动落地）：${p.decision ?? p.detail.join("；")}${p.decidedNote ? ` ZL 的说明：${p.decidedNote}` : ""}`;
  writeFileSync(file, `${text.trimEnd()}\n\n## ${day} 落地 ${p.id}\n\n${body}\n`);
  return id;
}

function commit(files: string[], message: string) {
  if (!loadOps().git.commit || !existsSync(join(paths.root, ".git"))) return;
  try {
    execFileSync("git", ["add", "--", ...files], { cwd: paths.root, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", message, "--", ...files], { cwd: paths.root, stdio: "pipe" });
  } catch (err) {
    log.warn(`[apply] git 提交失败（改动已生效）：${(err as Error).message.split("\n")[0]}`);
  }
}

/** 落地所有已同意、可以自动落地的事项。返回落地了哪些。 */
export function applyAccepted(now = new Date()): Proposal[] {
  if (inFreeze(now)) return [];
  const done: Proposal[] = [];
  for (const p of allProposals().filter((x) => x.status === "accepted" && x.apply.kind === "replace_file")) {
    if (p.apply.kind !== "replace_file") continue;
    const from = join(paths.root, p.apply.from), to = join(paths.root, p.apply.to);
    if (!existsSync(from)) { log.error(`[apply] ${p.id} 的候选文件不存在：${p.apply.from}`); continue; }
    copyFileSync(from, to);
    const did = appendDecision(p, now);
    const applied = markApplied(p.id, `已用 ${p.apply.from} 替换 ${p.apply.to}（${did}）`, now);
    addNote(p.id, `按你的同意落地「${p.title}」：已替换 ${p.apply.to}，记为 ${did}；评测会在下一轮空闲时重跑。`, now);
    commit([p.apply.to, "docs/DECISIONS.md"], `${p.id}: 落地「${p.title}」（${did}，ZL 邮件同意）\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`);
    log.info(`[apply] 已落地 ${p.id}：${p.title}（${did}）`);
    done.push(applied);
  }
  return done;
}
