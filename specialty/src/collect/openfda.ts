// openFDA 医疗器械记录。510(k) 决定日期、FDA 召回分类日期和企业发起召回日期分别保留。
import type { SourceConfig, SourceHealth } from "../lib/types.ts";
import { fetchText } from "../lib/http.ts";
import { blockedHealth, makeItem, noteFetch, saveSnapshot, type CollectContext, type RawItem, type SourceResult } from "./common.ts";

interface DeviceRecord {
  k_number?: string;
  decision_date?: string;
  applicant?: string;
  device_name?: string;
  decision_description?: string;
  cfres_id?: string;
  res_event_number?: string;
  product_res_number?: string;
  event_date_posted?: string;
  event_date_initiated?: string;
  recalling_firm?: string;
  product_description?: string;
  reason_for_recall?: string;
}

function validDay(day?: string): day is string {
  return !!day && /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day))
    && new Date(day).toISOString().slice(0, 10) === day;
}

function deviceItem(source: SourceConfig, row: DeviceRecord, date: string, ctx: CollectContext, updated: string): RawItem {
  const isRecall = source.id === "fda-recall";
  const id = isRecall ? row.cfres_id : row.k_number;
  const company = isRecall ? row.recalling_firm : row.applicant;
  const product = isRecall ? row.product_description : row.device_name;
  const decision = row.decision_description;
  if (!id || !company || !product || (!isRecall && !decision)) throw Error("openFDA 记录缺少编号、公司、产品或决定");
  const name = product.split("\n")[0].trim().slice(0, 200);
  const detail = isRecall ? "cfres/res.cfm?id=" : "cfpmn/pmn.cfm?ID=";
  return makeItem({
    source,
    externalId: id,
    url: "https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/" + detail + encodeURIComponent(id),
    ids: isRecall ? {} : { kNumber: id },
    title: isRecall ? `FDA recall classification: ${company} — ${name}` : `FDA 510(k) ${id}: ${company} — ${name} (${decision})`,
    summary: isRecall
      ? [`FDA recall classification posted ${date}.`, row.product_res_number, row.event_date_initiated && `Firm initiated ${row.event_date_initiated}.`, row.reason_for_recall, product].filter(Boolean).join(" ").slice(0, 2000)
      : `FDA 510(k) decision date: ${date}. Applicant: ${company}. Device: ${product}. Decision: ${decision}.`,
    publishedAt: new Date(date).toISOString(),
    datePrecision: "date",
    dateSource: "api",
    collectedAt: ctx.now.toISOString(),
    extra: {
      eventType: isRecall ? "recall_safety" : decision === "Substantially Equivalent" ? "regulatory_approval" : undefined,
      market: "US",
      databaseUpdated: updated,
      decisionDate: row.decision_date,
      classificationDate: row.event_date_posted,
      initiatedDate: row.event_date_initiated,
      recallEvent: row.res_event_number,
      recallNumber: row.product_res_number
    }
  });
}

export async function collectOpenFda(source: SourceConfig, ctx: CollectContext, health: SourceHealth): Promise<SourceResult> {
  const items: RawItem[] = [];
  const limit = source.config.maxRecords;
  if (!source.url || !limit || !["fda-510k", "fda-recall"].includes(source.id)) throw Error("openFDA 数据集或上限未配置");
  const field = source.id === "fda-recall" ? "event_date_posted" : "decision_date";
  const to = Date.parse(ctx.to);
  const from = ctx.mode === "backfill" ? Date.parse(ctx.from) : to - ctx.calendar.window.days * 86_400_000;
  const endDay = new Date(to - 1).toISOString().slice(0, 10);
  const url = new URL(source.url);
  // 倒序读到区间起点，保留无新决定时的数据库更新时间。openFDA 无匹配时会返回 HTTP 404。
  url.searchParams.set("search", `${field}:[19000101 TO ${endDay.replaceAll("-", "")}]`);
  url.searchParams.set("sort", field + ":desc");
  let fetched = 0;
  let total = Infinity;
  try {
    while (fetched < limit && fetched < total) {
      url.searchParams.set("limit", String(Math.min(25, limit - fetched)));
      url.searchParams.set("skip", String(fetched));
      const result = await fetchText(url.toString(), { timeoutMs: 30_000, retries: 1, fetcher: ctx.fetchImpl });
      noteFetch(health, result, await saveSnapshot(ctx, source.id, "json", result.body));
      const { meta, results } = JSON.parse(result.body) as {
        meta: { last_updated: string; results: { total: number; skip: number } };
        results: DeviceRecord[];
      };
      if (!validDay(meta?.last_updated) || !Number.isFinite(meta.results?.total) || meta.results.skip !== fetched || !Array.isArray(results) || !results.length) {
        throw Error("openFDA 响应无有效分页记录");
      }
      health.pagination.pages++;
      total = meta.results.total;
      if (meta.last_updated < endDay) {
        health.pagination.truncated = true;
        health.pagination.reason = `openFDA 数据集仅更新至 ${meta.last_updated}，查询截止 ${endDay}`;
      }
      for (const row of results) {
        const date = row[field];
        if (!validDay(date)) throw Error("openFDA 记录缺少有效日期");
        if (Date.parse(date) < from) {
          health.pagination.complete = !health.pagination.truncated;
          return { items, health };
        }
        if (Date.parse(date) >= to) continue;
        const item = deviceItem(source, row, date, ctx, meta.last_updated);
        items.push(item);
        health.parsed++;
        health.validDates++;
        health.latest ??= item.publishedAt!;
        health.earliest = item.publishedAt!;
      }
      fetched += results.length;
    }
    if (fetched < total) {
      health.pagination.truncated = true;
      health.pagination.reason = `openFDA 达到 maxRecords=${limit}`;
    }
    health.pagination.complete = !health.pagination.truncated;
  } catch (error) {
    blockedHealth(health, error, [url.toString()]);
  }
  return { items, health };
}
