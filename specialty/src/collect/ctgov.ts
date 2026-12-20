// ClinicalTrials.gov API v2：按更新时间/首次发布窗口增量，跟随 nextPageToken 完整分页。
import type { SourceConfig, SourceHealth } from "../lib/types.ts";
import type { Queries } from "../lib/config.ts";
import { BlockedError, fetchText } from "../lib/http.ts";
import { makeItem, noteFetch, saveSnapshot, type CollectContext, type RawItem, type SourceResult } from "./common.ts";
import { appendJsonl, readJsonlTree } from "../lib/fsx.ts";

export interface CtgovObservation {
  nct: string;
  status: string;
  resultsPostedDate: string;
  lastUpdatePostDate: string;
  observedAt: string;
}

const str = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value) : "");

/** 比较两次存档的版本日期，不能把仅有日期的更新时间当成当天零点。 */
export function verifiedChange(prior: CtgovObservation, current: CtgovObservation, stream: string): boolean {
  if (!prior?.nct || prior.nct !== current?.nct || !(Date.parse(prior.observedAt) < Date.parse(current.observedAt))) return false;
  const day = stream === "results_posted" ? current.resultsPostedDate : current.lastUpdatePostDate;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > current.observedAt.slice(0, 10) || day < prior.observedAt.slice(0, 10)) return false;
  if (stream === "results_posted") return !prior.resultsPostedDate;
  return stream === "status_change" && Boolean(prior.status && current.status && prior.status !== current.status
    && prior.lastUpdatePostDate && prior.lastUpdatePostDate < day);
}

export function changeItem(source: SourceConfig, topic: string, protocol: any, old: CtgovObservation, current: CtgovObservation, stream: string): RawItem | undefined {
  if (!verifiedChange(old, current, stream)) return;
  const nct = current.nct;
  const day = stream === "results_posted" ? current.resultsPostedDate : current.lastUpdatePostDate;
  const title = str(protocol?.identificationModule?.briefTitle);
  if (!title || protocol?.identificationModule?.nctId !== nct) return;
  const update = stream === "status_change"
    ? `ClinicalTrials.gov status changed from ${old.status} to ${current.status}; update posted ${day}.`
    : `ClinicalTrials.gov results first posted ${day}; prior observation had no results post date.`;
  const summary = [update, str(protocol?.descriptionModule?.briefSummary)].filter(Boolean).join(" ");
  return makeItem({ source, url: `https://clinicaltrials.gov/study/${nct}`, externalId: `nct-${nct}-${stream}-${day}`,
    title, summary, publishedAt: new Date(`${day}T00:00:00Z`).toISOString(), datePrecision: "date", dateSource: "api",
    ids: { nct }, topics: [topic], collectedAt: current.observedAt,
    extra: { stream, countries: studyCountries(protocol), overallStatus: current.status, priorObservation: old, currentObservation: current } });
}

export function studyCountries(protocol: any): string[] {
  const sites = (protocol?.contactsLocationsModule?.locations ?? []) as Array<{ country?: string }>;
  return [...new Set(sites.map(site => str(site.country).trim()).filter(Boolean))].sort();
}

function sponsorTypeOf(protocol: any): { sponsorType: string; by: "rule" } {
  const lead = str(protocol?.sponsorCollaboratorsModule?.leadSponsor?.class);
  const collaborators = (protocol?.sponsorCollaboratorsModule?.collaborators ?? []) as any[];
  if (lead === "INDUSTRY") return { sponsorType: "企业发起", by: "rule" };
  if (collaborators.some((entry) => str(entry?.class) === "INDUSTRY")) return { sponsorType: "医院/学术发起·企业参与", by: "rule" };
  if (lead === "NETWORK" || lead === "NIH" || lead === "FED") return { sponsorType: "政府/其他", by: "rule" };
  if (lead === "OTHER" || lead === "UNKNOWN") return { sponsorType: "不明", by: "rule" };
  return { sponsorType: "医院/学术发起", by: "rule" };
}

export async function collectCtgov(source: SourceConfig, ctx: CollectContext, queries: Queries, health: SourceHealth): Promise<SourceResult> {
  const items: RawItem[] = [];
  const maxRecords = source.config.maxRecords ?? 300;
  const from = ctx.mode === "backfill" ? ctx.from.slice(0, 10) : new Date(Date.parse(ctx.from) - 6 * 86_400_000).toISOString().slice(0, 10);
  const to = ctx.to.slice(0, 10);
  const searches = Object.entries(queries.ctgovConditions).map(([topic, condition]) => ({ topic, condition, intervention: "", label: `CT.gov:${topic}` }));
  for (const [topic, branches] of Object.entries(queries.ctgovConditionsBranches ?? {})) for (const [name, branch] of Object.entries(branches)) searches.push({ topic, ...branch, label: `CT.gov:${topic}:${name}` });
  for (const { topic, condition, intervention, label } of searches) {
    try {
      let token: string | undefined;
      let fetched = 0;
      let total = 0;
      do {
        const url = new URL("https://clinicaltrials.gov/api/v2/studies");
        url.searchParams.set("query.cond", condition);
        if (intervention) url.searchParams.set("query.intr", intervention);
        url.searchParams.set("filter.advanced", `AREA[StudyFirstPostDate]RANGE[${from},${to}] AND AREA[InterventionType]DEVICE`);
        url.searchParams.set("pageSize", "100");
        url.searchParams.set("countTotal", "true");
        if (token) url.searchParams.set("pageToken", token);
        const response = await fetchText(url.toString(), { timeoutMs: 25_000, retries: 2, fetcher: ctx.fetchImpl, validate: (body) => body.includes("studies") });
        noteFetch(health, response, await saveSnapshot(ctx, source.id, "json", response.body));
        const page = JSON.parse(response.body) as { studies?: any[]; totalCount?: number; nextPageToken?: string };
        total = page.totalCount ?? total;
        for (const study of page.studies ?? []) {
          const protocol = study.protocolSection;
          const nct = str(protocol?.identificationModule?.nctId);
          const title = str(protocol?.identificationModule?.briefTitle).replace(/\s+/g, " ").trim();
          if (!nct || !title) continue;
          const firstPost = str(protocol?.statusModule?.studyFirstPostDateStruct?.date);
          const lastUpdate = str(protocol?.statusModule?.lastUpdatePostDateStruct?.date);
          const interventions = ((protocol?.armsInterventionsModule?.interventions ?? []) as any[]).map((entry) => str(entry?.name)).filter(Boolean);
          const sponsor = str(protocol?.sponsorCollaboratorsModule?.leadSponsor?.name);
          const sponsorInfo = sponsorTypeOf(protocol);
          const summary = [
            str(protocol?.descriptionModule?.briefSummary),
            interventions.length ? `Devices: ${interventions.join(", ")}` : "",
            sponsor ? `Lead sponsor: ${sponsor}` : "",
            str(protocol?.statusModule?.overallStatus) ? `Status: ${str(protocol?.statusModule?.overallStatus)}` : ""
          ]
            .filter(Boolean)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim();
          items.push(
            makeItem({
              source,
              url: `https://clinicaltrials.gov/study/${nct}`,
              externalId: `nct-${nct}`,
              title,
              summary: summary.slice(0, 2000),
              publishedAt: /^\d{4}-\d{2}-\d{2}$/.test(firstPost) ? new Date(`${firstPost}T00:00:00Z`).toISOString() : null,
              datePrecision: /^\d{4}-\d{2}-\d{2}$/.test(firstPost) ? "date" : "unknown",
              dateSource: /^\d{4}-\d{2}-\d{2}$/.test(firstPost) ? "api" : "unknown",
              ids: { nct },
              extra: {
                stream: "new_registration",
                specialty: queries.specialtyByBranch?.[label.slice("CT.gov:".length)],
                countries: studyCountries(protocol),
                overallStatus: str(protocol?.statusModule?.overallStatus),
                phase: ((protocol?.designModule?.phases ?? []) as unknown[]).map(str),
                lastUpdatePostDate: lastUpdate,
                leadSponsor: { name: sponsor, class: str(protocol?.sponsorCollaboratorsModule?.leadSponsor?.class) },
                interventions: interventions.map((name) => ({ type: "DEVICE", name })),
                isFdaRegulatedDevice: Boolean(protocol?.designModule?.deviceInfo),
                sponsorType: sponsorInfo.sponsorType,
                sponsorTypeBy: sponsorInfo.by,
                query: label
              },
              topics: [topic],
              collectedAt: ctx.now.toISOString()
            })
          );
          health.parsed++;
          if (/^\d{4}-\d{2}-\d{2}$/.test(firstPost)) {
            health.validDates++;
            const iso = new Date(`${firstPost}T00:00:00Z`).toISOString();
            if (!health.earliest || iso < health.earliest) health.earliest = iso;
            if (!health.latest || iso > health.latest) health.latest = iso;
          }
        }
        fetched += page.studies?.length ?? 0;
        token = page.nextPageToken;
        health.pagination.pages++;
        if (token && fetched >= maxRecords) {
          health.pagination.truncated = true;
          health.pagination.reason = `${label}: 达到 maxRecords=${maxRecords}`;
          break;
        }
      } while (token);
      if (total > fetched) {
        health.pagination.truncated = health.pagination.truncated || fetched < total;
        health.pagination.reason = health.pagination.reason ?? `${label}: 取得 ${fetched}/${total}`;
      }
    } catch (error) {
      health.status = error instanceof BlockedError ? "blocked" : "error";
      health.error = [health.error, `${label}: ${String(error)}`].filter(Boolean).join("; ");
    }
  }
  items.push(...await collectUpdates(source, ctx, queries, health, from, to, maxRecords));
  health.pagination.complete = !health.pagination.truncated;
  return { items, health };
}

async function collectUpdates(source: SourceConfig, ctx: CollectContext, queries: Queries, health: SourceHealth, from: string, to: string, maxRecords: number): Promise<RawItem[]> {
  const observationPath = "data/state/ctgov-observations.jsonl";
  const previous = new Map<string, CtgovObservation>();
  for (const row of (await readJsonlTree(observationPath)).records as CtgovObservation[]) if (row?.nct) previous.set(row.nct, row);
  const observed = new Map<string, CtgovObservation>();
  const changes = new Map<string, RawItem>();
  const updates = Object.entries(queries.ctgovConditions).map(([topic, condition]) => ({ topic, condition, intervention: "" }));
  for (const [topic, branches] of Object.entries(queries.ctgovConditionsBranches ?? {})) {
    for (const branch of Object.values(branches)) updates.push({ topic, ...branch });
  }
  for (const { topic, condition, intervention } of updates) {
    let token: string | undefined;
    let fetched = 0;
    do {
      try {
        const url = new URL("https://clinicaltrials.gov/api/v2/studies");
        url.searchParams.set("query.cond", condition);
        if (intervention) url.searchParams.set("query.intr", intervention);
        url.searchParams.set("filter.advanced", `AREA[LastUpdatePostDate]RANGE[${from},${to}] AND AREA[InterventionType]DEVICE`);
        url.searchParams.set("pageSize", "100");
        if (token) url.searchParams.set("pageToken", token);
        const response = await fetchText(url.toString(), { timeoutMs: 25_000, retries: 2, fetcher: ctx.fetchImpl, validate: (body) => body.includes("studies") });
        noteFetch(health, response, await saveSnapshot(ctx, source.id, "json", response.body));
        const page = JSON.parse(response.body) as { studies?: any[]; nextPageToken?: string };
        for (const study of page.studies ?? []) {
          const protocol = study.protocolSection;
          const nct = str(protocol?.identificationModule?.nctId);
          if (!nct) continue;
          const current: CtgovObservation = {
            nct, status: str(protocol?.statusModule?.overallStatus),
            resultsPostedDate: str(protocol?.statusModule?.resultsFirstPostDateStruct?.date),
            lastUpdatePostDate: str(protocol?.statusModule?.lastUpdatePostDateStruct?.date),
            observedAt: ctx.now.toISOString()
          };
          observed.set(nct, current);
          const old = previous.get(nct);
          if (!old) continue; // 首次观察只建立基线，不能声称发生变化。
          for (const stream of ["status_change", "results_posted"]) {
            const item = changeItem(source, topic, protocol, old, current, stream);
            if (!item) continue;
            const prior = changes.get(item.id);
            if (prior) prior.topics = [...new Set([...prior.topics, topic])];
            else changes.set(item.id, item);
          }
        }
        fetched += page.studies?.length ?? 0;
        token = page.nextPageToken;
        health.pagination.pages++;
        if (token && fetched >= maxRecords) {
          health.pagination.truncated = true;
          health.pagination.reason = `CT.gov 更新流达到 maxRecords=${maxRecords}`;
          break;
        }
      } catch (error) {
        health.status = error instanceof BlockedError ? "blocked" : "error";
        health.error = [health.error, `CT.gov 更新流 ${topic}: ${String(error)}`].filter(Boolean).join("; ");
        break;
      }
    } while (token);
  }
  await appendJsonl(observationPath, [...observed.values()].filter((row) => {
    const old = previous.get(row.nct);
    return !old || old.status !== row.status || old.resultsPostedDate !== row.resultsPostedDate || old.lastUpdatePostDate !== row.lastUpdatePostDate;
  }));
  return [...changes.values()];
}
