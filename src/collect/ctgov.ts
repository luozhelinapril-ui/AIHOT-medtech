// ClinicalTrials.gov API v2：器械干预的试验。
// 三类事件：新注册（new_registration）、状态变化（status_change）、结果发布（results_posted）。
// 状态变化要和本地记住的上一次状态比对（data/state/ctgov-status.json）：第一次见到的老试验只记基线，不报告。
// 企业发起/参与靠发起方的机构类别（规则层），名称像公司但类别为 OTHER 的留给模型判断（judge 阶段）。
import { fetchJson } from "../lib/http.ts";
import { readJson, writeJson } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";
import { collapse, truncate } from "../lib/text.ts";
import type { CtgovExtra } from "../lib/types.ts";
import type { Candidate, Collector } from "./types.ts";

const API = "https://clinicaltrials.gov/api/v2/studies";
const MAX_PAGES = 10;

export interface StatusSnapshot { overallStatus: string; hasResults: boolean; lastUpdate: string }
export type StatusState = Record<string, StatusSnapshot>;

type Party = { name: string; class: string };

const COMPANY_LIKE = /\b(inc|ltd|llc|l\.l\.c|gmbh|corp|corporation|co\.|company|s\.?a\.?s?|s\.?r\.?l|s\.?p\.?a|ag|b\.?v|n\.?v|pty|plc|kk|medical|medtech|technolog(y|ies)|therapeutics|healthcare|devices?|surgical|robotics|biosciences?|systems|scientific|labs?)\b|有限公司|股份|科技|医疗器械/i;
const INSTITUTION_LIKE = /\b(hospital|universit|college|institut|cent(er|re)|clinic|foundation|school|health system|ministry|council|faculty|research network|group)\b|医院|大学|学院|研究所|中心/i;

/** 规则层判定发起方类型（taxonomy.sponsorTypes）。needsModel=true 表示名称像公司但类别不是 INDUSTRY，交给模型复核。 */
export function classifySponsor(lead: Party | undefined, collaborators: Party[] = []): { sponsorType: string; needsModel: boolean } {
  if (!lead) return { sponsorType: "不明", needsModel: false };
  const industryCollaborator = collaborators.some((c) => c.class === "INDUSTRY");
  if (lead.class === "INDUSTRY") return { sponsorType: "企业发起", needsModel: false };
  if (industryCollaborator) return { sponsorType: "医院/学术发起·企业参与", needsModel: false };
  if (["NIH", "FED", "OTHER_GOV"].includes(lead.class)) return { sponsorType: "政府/其他", needsModel: false };
  const companyLike = COMPANY_LIKE.test(lead.name) && !INSTITUTION_LIKE.test(lead.name);
  const collaboratorCompanyLike = collaborators.some((c) => COMPANY_LIKE.test(c.name) && !INSTITUTION_LIKE.test(c.name));
  if (companyLike || collaboratorCompanyLike) return { sponsorType: "不明", needsModel: true };
  if (lead.class === "OTHER") return { sponsorType: "医院/学术发起", needsModel: false };
  return { sponsorType: "不明", needsModel: false };
}

interface Study { protocolSection?: any; hasResults?: boolean }

async function query(advanced: string): Promise<{ studies: Study[]; total: number; truncated: boolean }> {
  const studies: Study[] = [];
  let token: string | undefined;
  let total = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `${API}?format=json&countTotal=true&pageSize=100&filter.advanced=${encodeURIComponent(advanced)}${token ? `&pageToken=${token}` : ""}`;
    const res = await fetchJson<{ studies?: Study[]; nextPageToken?: string; totalCount?: number }>(url, { timeoutMs: 45_000 });
    if (page === 0) total = res.totalCount ?? 0;
    studies.push(...(res.studies ?? []));
    token = res.nextPageToken;
    if (!token) return { studies, total, truncated: false };
  }
  return { studies, total, truncated: true };
}

function describeStudy(p: any, sponsorType: string): string {
  const id = p.identificationModule ?? {};
  const st = p.statusModule ?? {};
  const sp = p.sponsorCollaboratorsModule ?? {};
  const design = p.designModule ?? {};
  const interventions = (p.armsInterventionsModule?.interventions ?? []) as Array<{ type: string; name: string; description?: string }>;
  const countries = [...new Set(((p.contactsLocationsModule?.locations ?? []) as Array<{ country?: string }>).map((l) => l.country).filter(Boolean))];
  const lines = [
    `Official title: ${id.officialTitle ?? id.briefTitle ?? ""}`,
    `Conditions: ${(p.conditionsModule?.conditions ?? []).join("; ")}`,
    `Interventions: ${interventions.map((i) => `[${i.type}] ${i.name}${i.description ? ` — ${collapse(i.description).slice(0, 300)}` : ""}`).join("; ")}`,
    `Lead sponsor: ${sp.leadSponsor?.name ?? ""} (${sp.leadSponsor?.class ?? ""})`,
    `Collaborators: ${((sp.collaborators ?? []) as Party[]).map((c) => `${c.name} (${c.class})`).join("; ") || "none"}`,
    `Sponsor type (rule): ${sponsorType}`,
    `Study type: ${design.studyType ?? ""}; phases: ${(design.phases ?? []).join(", ") || "N/A"}; enrollment: ${design.enrollmentInfo?.count ?? "?"}`,
    `Status: ${st.overallStatus ?? ""}; start: ${st.startDateStruct?.date ?? "?"}; primary completion: ${st.primaryCompletionDateStruct?.date ?? "?"}`,
    `FDA-regulated device: ${p.oversightModule?.isFdaRegulatedDevice ?? "unknown"}`,
    `Countries: ${countries.join(", ") || "unknown"}`,
    "",
    collapse(p.descriptionModule?.briefSummary ?? ""),
  ];
  return truncate(lines.join("\n"), 8000);
}

/** 把一批试验与本地状态比对，产出事件。纯函数，便于测试。 */
export function diffStudies(studies: Study[], state: StatusState, sinceDay: string): { candidates: Candidate[]; next: StatusState } {
  const next: StatusState = { ...state };
  const candidates: Candidate[] = [];
  for (const s of studies) {
    const p = s.protocolSection ?? {};
    const nct: string | undefined = p.identificationModule?.nctId;
    if (!nct) continue;
    const st = p.statusModule ?? {};
    const sp = p.sponsorCollaboratorsModule ?? {};
    const snapshot: StatusSnapshot = {
      overallStatus: st.overallStatus ?? "UNKNOWN",
      hasResults: Boolean(s.hasResults),
      lastUpdate: st.lastUpdatePostDateStruct?.date ?? "",
    };
    const before = state[nct];
    next[nct] = snapshot;
    const firstPosted: string = st.studyFirstPostDateStruct?.date ?? "";
    const resultsPosted: string = st.resultsFirstPostDateStruct?.date ?? "";
    const { sponsorType, needsModel } = classifySponsor(sp.leadSponsor, sp.collaborators ?? []);
    const base = (stream: CtgovExtra["stream"], date: string, key: string, statusBefore?: string): Candidate => ({
      url: `https://clinicaltrials.gov/study/${nct}`,
      title: collapse(p.identificationModule?.briefTitle ?? nct),
      summary: truncate(collapse(p.descriptionModule?.briefSummary ?? ""), 1500) || undefined,
      body: describeStudy(p, sponsorType),
      publishedAt: date ? new Date(`${date}T00:00:00Z`).toISOString() : null,
      dateOnly: true,
      ids: { nct },
      lang: "en",
      key,
      extra: {
        stream,
        statusBefore,
        overallStatus: snapshot.overallStatus,
        phase: p.designModule?.phases ?? [],
        leadSponsor: sp.leadSponsor,
        collaborators: sp.collaborators ?? [],
        interventions: (p.armsInterventionsModule?.interventions ?? []).map((i: any) => ({ type: i.type, name: i.name })),
        isFdaRegulatedDevice: p.oversightModule?.isFdaRegulatedDevice,
        sponsorType,
        sponsorTypeBy: "rule",
        sponsorNeedsModel: needsModel,
        enrollment: p.designModule?.enrollmentInfo?.count,
        conditions: p.conditionsModule?.conditions ?? [],
      } satisfies CtgovExtra & Record<string, unknown>,
    });
    if (!before && firstPosted >= sinceDay) {
      candidates.push(base("new_registration", firstPosted, `nct:${nct}:new`));
      continue;
    }
    if (snapshot.hasResults && resultsPosted >= sinceDay && !before?.hasResults) {
      candidates.push(base("results_posted", resultsPosted, `nct:${nct}:results`));
    }
    if (before && before.overallStatus !== snapshot.overallStatus) {
      candidates.push(base("status_change", snapshot.lastUpdate, `nct:${nct}:status:${snapshot.overallStatus}:${snapshot.lastUpdate}`, before.overallStatus));
    }
  }
  return { candidates, next };
}

export const collectCtgov: Collector = async (source, ctx) => {
  const types: string[] = source.config.interventionTypes ?? ["DEVICE"];
  const typeFilter = types.map((t) => `AREA[InterventionType]${t}`).join(" OR ");
  // CT.gov 的日期是美国东部的日历日；往前多留一天，重复的由去重挡掉
  const sinceDay = new Date(ctx.since.getTime() - 86_400_000).toISOString().slice(0, 10);
  const errors: string[] = [];
  const fresh = await query(`(${typeFilter}) AND AREA[StudyFirstPostDate]RANGE[${sinceDay},MAX]`);
  const updated = await query(`(${typeFilter}) AND AREA[LastUpdatePostDate]RANGE[${sinceDay},MAX]`);
  for (const [name, r] of [["新注册", fresh], ["最近更新", updated]] as const) {
    if (r.truncated) errors.push(`${name}查询共 ${r.total} 条，超过 ${MAX_PAGES * 100} 条上限，只处理了前 ${r.studies.length} 条`);
  }
  const byNct = new Map<string, Study>();
  for (const s of [...fresh.studies, ...updated.studies]) {
    const nct = s.protocolSection?.identificationModule?.nctId;
    if (nct) byNct.set(nct, s);
  }
  const stateFile = paths.state("ctgov-status.json");
  const state = readJson<StatusState>(stateFile, {});
  const { candidates, next } = diffStudies([...byNct.values()], state, sinceDay);
  // 状态在原始条目落盘之后才保存：中途失败时，下次还能重新发现这些变化
  return { candidates, errors, fetched: byNct.size, commit: () => writeJson(stateFile, next) };
};
