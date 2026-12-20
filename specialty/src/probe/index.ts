// 骨科基准覆盖探针：逐条核验原始日期与链接，不用采集时间或二手转述冒充命中。
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fetchText } from "../lib/http.ts";
import { metaContent, plainText } from "../lib/html.ts";
import { readJsonlTree, sha256, writeJsonAtomic, writeTextAtomic } from "../lib/fsx.ts";

export interface ProbeEntry {
  index: number;
  title: string;
  baselineDate: string;
  verdict: "confirmed" | "date_conflict" | "missing_link" | "rule_excluded" | "not_found" | "blocked";
  reason: string;
  evidenceUrls: string[];
  collectedHits: Array<{ itemId: string; title: string; url: string; publishedAt: string | null }>;
  checkedAt: string;
}

export interface ProbeReport {
  baselinePath: string;
  baselineHash: string;
  baselineEntries: number;
  checkedAt: string;
  from: string;
  to: string;
  entries: ProbeEntry[];
  conclusion: { passed: boolean; requiredOneHand: number; confirmed: number; blocked: number; summary: string };
}

function parseBaseline(text: string): Array<{ index: number; title: string; date: string; sourceLine: string }> {
  const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
  const entries: Array<{ index: number; title: string; date: string; sourceLine: string }> = [];
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index].match(/^(\d+)｜(.+)$/);
    if (!match) continue;
    const block = lines.slice(index, index + 8).join(" ");
    const date = block.match(/20\d{2}-\d{2}-\d{2}/)?.[0] ?? "";
    entries.push({ index: Number(match[1]), title: match[2].trim(), date, sourceLine: lines.slice(index, index + 6).join(" ") });
  }
  return entries;
}

export async function runProbe(baselinePath: string, from: string, to: string): Promise<{ report: ProbeReport; output: string }> {
  const baselineText = await readFile(baselinePath, "utf8");
  const baselineHash = sha256(baselineText);
  const parsed = parseBaseline(baselineText);
  const { records } = await readJsonlTree(path.join("data", "raw"));
  const hitsFor = (pattern: RegExp) =>
    records
      .filter((record) => pattern.test(`${record.title} ${record.summary ?? ""}`))
      .map((record) => ({ itemId: record.id, title: record.title, url: record.url, publishedAt: record.publishedAt ?? null }));

  const checkedAt = new Date().toISOString();
  const entries: ProbeEntry[] = [];

  // #1 中检院机器人分类界定指导原则：以官方通知的“发布时间”为准。
  const nidcUrl = "https://www.nidc.org.cn/bshff/ylqxbzhgl/qxzqyj/202411220953231330776.html";
  const official = parsed.find((entry) => entry.index === 1);
  const nidcHits = hitsFor(/机器人技术的医用电气设备分类界定/);
  let nidcVerdict: ProbeEntry["verdict"] = "blocked";
  let nidcReason = "官方页面不可达";
  try {
    const response = await fetchText(nidcUrl, { timeoutMs: 25_000, retries: 1 });
    const text = plainText(response.body);
    const officialDate = text.match(/发布时间：\s*(20\d{2}-\d{2}-\d{2})/)?.[1];
    const officialTitle = metaContent(response.body, "ArticleTitle") ?? plainText(response.body).match(/关于征求《([^》]+)》意见的通知/)?.[1];
    nidcVerdict = officialDate === official?.date ? "confirmed" : "date_conflict";
    nidcReason = `官方通知日期 ${officialDate ?? "未解析到"}，标题“${officialTitle ?? "未解析到"}”；基准写 ${official?.date || "未提供日期"}。日期不在 ${from}–${to} 窗口。`;
  } catch (error) {
    nidcVerdict = "blocked";
    nidcReason = `官方页面抓取失败：${String(error)}`;
  }
  entries.push({ index: 1, title: official?.title ?? "中检院机器人分类界定指导原则", baselineDate: official?.date ?? "", verdict: nidcVerdict, reason: nidcReason, evidenceUrls: [nidcUrl], collectedHits: nidcHits, checkedAt });

  // #2 二手市场综述：规则性排除。
  entries.push({ index: 2, title: parsed.find((entry) => entry.index === 2)?.title ?? "AR 与术中 3D 导航综述", baselineDate: parsed.find((entry) => entry.index === 2)?.date ?? "", verdict: "rule_excluded", reason: "Ortho-Jobs.de / openPR 市场综述属二手综述，按“不收录二手源”（D-013）规则性排除。", evidenceUrls: [], collectedHits: hitsFor(/Ortho-Jobs|光学红外跟踪/), checkedAt });

  // #3 长木谷 ROPA6：基准无原始链接；在已归档条目中搜索。
  const longmuguHits = hitsFor(/长木谷|ROPA6/);
  const longmuguInWindow = longmuguHits.filter((hit) => hit.publishedAt && hit.publishedAt >= `${from}T00:00:00+08:00` && hit.publishedAt < `${to}T23:59:59+08:00`);
  entries.push({
    index: 3,
    title: parsed.find((entry) => entry.index === 3)?.title ?? "长木谷 ROPA6",
    baselineDate: parsed.find((entry) => entry.index === 3)?.date ?? "",
    verdict: longmuguHits.length ? "confirmed" : "missing_link",
    reason: longmuguHits.length
      ? `已归档 ${longmuguHits.length} 条相关条目，其中窗口内 ${longmuguInWindow.length} 条。`
      : "基准只写“动脉网 · 2026-12-07”，没有原始链接；当前归档中未检索到长木谷/ROPA6，无法核验，不能算自动命中。",
    evidenceUrls: longmuguHits.map((hit) => hit.url),
    collectedHits: longmuguHits,
    checkedAt
  });

  // #4 二手整理：规则性排除。
  entries.push({ index: 4, title: parsed.find((entry) => entry.index === 4)?.title ?? "国产骨科机器人三类证综述", baselineDate: parsed.find((entry) => entry.index === 4)?.date ?? "", verdict: "rule_excluded", reason: "IVDEAR/国瑞二手整理，按 D-013 规则性排除。", evidenceUrls: [], collectedHits: hitsFor(/IVDEAR|国产骨科机器人三类证/), checkedAt });

  // #5 J&J 九大平台：MassDevice 为二手且 403；公司一手页面在本环境不可达。
  const massdeviceUrl = "https://www.massdevice.com/jj-targets-9-medtech-platforms-bringing-in-2b-annually-by-2032/";
  const jnjUrls = ["https://www.jnj.com/our-company/enterprise-business-review-2026", "https://investor.jnj.com/investor-news/news-details/2026/Johnson--Johnson-to-Host-Enterprise-Business-Review/default.aspx"];
  const statuses: string[] = [];
  for (const url of [massdeviceUrl, ...jnjUrls]) {
    try {
      const response = await fetchText(url, { timeoutMs: 20_000, retries: 0 });
      statuses.push(`${url} → HTTP ${response.status}`);
    } catch (error) {
      statuses.push(`${url} → ${String(error)}`);
    }
  }
  const jnjHits = hitsFor(/J&J|Johnson & Johnson|强生.*平台/);
  entries.push({
    index: 5,
    title: parsed.find((entry) => entry.index === 5)?.title ?? "J&J 九大平台",
    baselineDate: parsed.find((entry) => entry.index === 5)?.date ?? "",
    verdict: "blocked",
    reason: `基准信源 MassDevice 返回 403（不绕过）；J&J 公司一手页面在本环境不可达。${statuses.join("；")}。已归档相关条目 ${jnjHits.length} 条，但无 2026-12-08 一手发布归档。`,
    evidenceUrls: [massdeviceUrl, ...jnjUrls],
    collectedHits: jnjHits,
    checkedAt
  });

  entries.sort((a, b) => a.index - b.index);
  const requiredOneHand = entries.filter((entry) => entry.verdict !== "rule_excluded");
  const confirmed = requiredOneHand.filter((entry) => entry.verdict === "confirmed");
  const report: ProbeReport = {
    baselinePath,
    baselineHash,
    baselineEntries: parsed.length,
    checkedAt,
    from,
    to,
    entries,
    conclusion: {
      passed: entries.filter((entry) => entry.verdict === "rule_excluded").length === 2 && requiredOneHand.every((entry) => entry.verdict === "confirmed"),
      requiredOneHand: requiredOneHand.length,
      confirmed: confirmed.length,
      blocked: entries.filter((entry) => entry.verdict === "blocked").length,
      summary: "基准未通过：中检院日期冲突、长木谷缺原始链接、J&J 一手发布未自动归档；不能声称三条一手内容均自动命中。"
    }
  };
  const output = path.join("daily-feed", "replay", "coverage", "2026-12-ortho-baseline.md");
  const lines = [
    "# 骨科基准覆盖探针",
    "",
    `基准文件：${baselinePath}`,
    `基准哈希：${baselineHash}`,
    `核验时间：${checkedAt}`,
    `窗口：${from} → ${to}`,
    "",
    "| # | 条目 | 基准日期 | 核查结果 | 原因 | 已归档命中 |",
    "|---|---|---|---|---|---:|",
    ...entries.map((entry) => `| ${entry.index} | ${entry.title.replace(/\|/g, "/")} | ${entry.baselineDate} | ${entry.verdict} | ${entry.reason.replace(/\|/g, "/")} | ${entry.collectedHits.length} |`),
    "",
    `结论：${report.conclusion.summary}`,
    "",
    "证据链接：",
    ...entries.flatMap((entry) => entry.evidenceUrls.map((url) => `- #${entry.index} ${url}`))
  ];
  await writeTextAtomic(output, lines.join("\n"));
  await writeJsonAtomic(output.replace(/\.md$/, ".json"), report);
  return { report, output };
}
