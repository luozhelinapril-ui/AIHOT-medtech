// 离线复核。--archive 另需本机保存的 2026-12-14 周 raw、judged 原始记录。
import assert from "node:assert/strict";
import { readJsonlTree } from "../src/lib/fsx.ts";
import type { Item, JudgmentRecord } from "../src/lib/types.ts";
import { evidenceSupported, factErrors, normalizeEvidence } from "../src/judge/evidence.ts";

const negative = "The treatment did not meet its primary endpoint.";
assert(evidenceSupported('Title: "Device study". Summary: "' + negative + '"', "Device study " + negative));
assert(evidenceSupported("标题：‘Device study’；摘要：‘Safety & efficacy’", "Device study Safety &#38; efficacy"));
assert(!evidenceSupported('"The treatment did" "meet its primary endpoint."', negative));
assert(!evidenceSupported('Title: "Device study" invented conclusion', "Device study"));
assert(!evidenceSupported('Title: "A" Summary: "B"', "A B"));
assert(!evidenceSupported('Title: "Acme raised $760m"', "Acme raised $76m"));

function verify(source: string, summaryZh: string, registration = false): string[] {
  const item = registration
    ? { sourceType: "clinical_trial_registry" as const, sourceId: "ctgov", extra: { stream: "new_registration", overallStatus: "NOT_YET_RECRUITING" } }
    : { sourceType: "industry_media" as const, sourceId: "media" };
  return factErrors(item, { titleZh: "", summaryZh, whyItMatters: "" }, source);
}

assert.deepEqual(verify("Twenty-two patients. Success rate 85.6-95.5%. Eleven comparative clinical studies.", "22例，成功率85.6%至95.5%，11项研究。"), []);
assert(verify("Twenty-two patients. Success rate 85.6-95.5%.", "2例，成功率85.7%至95.5%").length);
assert.deepEqual(verify("Across its eight hospitals", "覆盖 8 家医院"), []);
assert(verify("Across its eight hospitals", "覆盖 9 家医院").length);
const funding = "Acme raised $76m. Products released in November 2024 and January 2026.";
assert.deepEqual(verify(funding, "Acme融资7600万美元，产品于2024年11月和2026年1月发布。"), []);
assert.deepEqual(verify(negative, "试验未达到主要终点"), []);
assert.deepEqual(verify("Trial registration", "拟评估能否显著改善运动能力", true), []);
assert.deepEqual(verify("First-in-human study", "首次人体研究尚未开始招募，计划完成首例植入。", true), []);
assert.deepEqual(verify("Trial of nine devices", "试验涉及9种器械"), []);
assert(verify(funding, "Acme融资7600万欧元").length);
assert(verify(funding, "Acme融资760万美元").length);
assert(verify(funding, "Acme融资7.6亿美元").length);
assert(verify(funding, "AnotherCo融资7600万美元").length);
assert(verify(funding, "FAKE公司融资7600万美元").length);
assert(verify(funding, "2024年1月和2026年11月发布").length);
assert(verify(funding, "11名参与者").length);
assert(verify("108 enrolled", "入组10人").length);
assert(verify("Rate of 12.5%", "比例为2.5%").length);
assert(verify(negative, "试验达到主要终点").length);
assert(verify("No significant improvement.", "明显改善症状").length);
assert(verify("Trial registration", "结果显示疗效确切", true).length);
assert(verify("First-in-human study", "已完成首例人体植入", true).length);
assert(verify("First-in-human study", "首例患者已入组", true).length);
assert(verify("Acme seeks FDA approval", "Acme获FDA批准").length);
console.log("引文格式、专名、金额、日期、否定和研究阶段检查通过");

if (process.argv.includes("--archive")) {
  const trialWeek = "data/judged/2026-12-14";
  const raw = new Map<string, Item>((await readJsonlTree("data/raw")).records.map((item) => [item.id, item]));
  const entries: JudgmentRecord[] = (await readJsonlTree(trialWeek)).records;
  const eye = [
    "NCT07990242", "43172426", "43181052", "43184345", "43181250", "43123995", "43181590", "NCT07991763",
    "43186649", "43187086", "43187321", "43191879", "43192765", "42082325", "42185033", "42086316",
    "42114964", "43198966", "43201794", "43204612"
  ];
  const original = entries.filter((entry) => entry.failure === "证据无法逐段在原文找到");
  for (const id of [...eye, "NCT07990801"]) {
    const record = original.find((entry) => {
      const ids = raw.get(entry.itemId)?.ids;
      return ids?.pmid === id || ids?.nct === id;
    });
    assert(record?.evidence && record.writing, "缺少历史样本 " + id);
    const item = raw.get(record.itemId)!;
    const source = normalizeEvidence(item.title + " " + (item.summary ?? ""));
    assert(evidenceSupported(record.evidence, source), id);
    const errors = factErrors(item, record.writing, source);
    // 原始归档为 >106，中文稿将它解释为 >10^6。保留数字拦截，不能依靠排版猜测。
    if (id === "43123995") assert(errors.some((error) => error.includes("数字无原文依据")));
    else assert.deepEqual(errors, [], id);
  }
  console.log("眼科历史引文匹配 20/20，其中 19 条可复评、1 条另有数字疑点。Hexiris 与 Neuralink 均可复评。");
}
