// 模型调用：OpenAI 兼容接口（DeepSeek / Kimi）。
// - 缓存：同样的模型 + 输入只付一次钱（.cache/llm/），重跑不重复花钱
// - 预算：每天的调用次数和估算花费有上限（config/selection.json 的 budget），超过就停
// - 记账：每次真实调用写入 data/llm-usage/（调用次数、token、估算花费）
// - 输出必须是 JSON；解析失败重试一次
import { existsSync, readFileSync } from "node:fs";
import { loadModels, loadSelection, type ModelPreset } from "../lib/config.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { appendJsonl, readJsonl, writeJson } from "../lib/jsonl.ts";
import { paths } from "../lib/paths.ts";
import { bjDay } from "../lib/time.ts";

export type Message = { role: "system" | "user" | "assistant"; content: string };

export interface CallOptions {
  temperature?: number;
  maxTokens?: number;
  /** 同一输入需要多次独立结果时（两次打分）用它区分缓存。 */
  variant?: string;
  /** 用指定的模型预设代替 config/models.json 里这一步的设置（W5 模型对比用；日常不传）。 */
  preset?: string;
}

export interface UsageRow { at: string; step: string; model: string; inputTokens: number; outputTokens: number; costCny: number }

export class BudgetExceeded extends Error {}
export class ModelUnavailable extends Error {}

/** 真正发请求的函数；测试里替换成假的。 */
export type Transport = (req: { url: string; apiKey: string; body: Record<string, unknown> }) => Promise<{ content: string; inputTokens: number; outputTokens: number }>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const httpTransport: Transport = async ({ url, apiKey, body }) => {
  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(attempt * 5000);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
      const text = await res.text();
      if (!res.ok) {
        lastError = `HTTP ${res.status}：${text.slice(0, 300)}`;
        if (res.status === 429 || res.status >= 500) continue;
        throw new ModelUnavailable(lastError);
      }
      const json = JSON.parse(text);
      return {
        content: json.choices?.[0]?.message?.content ?? "",
        inputTokens: json.usage?.prompt_tokens ?? 0,
        outputTokens: json.usage?.completion_tokens ?? 0,
      };
    } catch (err) {
      if (err instanceof ModelUnavailable) throw err;
      lastError = (err as Error).message;
    }
  }
  throw new ModelUnavailable(`模型调用失败（已重试）：${lastError}`);
};

let transport: Transport = httpTransport;
export function setTransport(t: Transport | null) {
  transport = t ?? httpTransport;
}

export interface ResolvedModel { name: string; url: string; apiKey: string; model: string; preset: ModelPreset }

export function resolveModel(step: string, presetName?: string): ResolvedModel {
  const cfg = loadModels();
  const name = presetName ?? cfg.steps[step] ?? cfg.steps.default ?? "deepseek";
  const preset = cfg.presets[name];
  if (!preset) throw new ModelUnavailable(`config/models.json 里没有名为 ${name} 的模型`);
  const base = process.env[preset.baseUrlEnv];
  const apiKey = process.env[preset.apiKeyEnv];
  const model = preset.model ?? (preset.modelEnv ? process.env[preset.modelEnv] : undefined);
  if (!base || !apiKey || !model) {
    throw new ModelUnavailable(`模型 ${name} 未配置：请在 .env 填写 ${[preset.baseUrlEnv, preset.apiKeyEnv, preset.modelEnv].filter(Boolean).join("、")}`);
  }
  return { name, url: `${base.replace(/\/$/, "")}/chat/completions`, apiKey, model, preset };
}

export function todayUsage(day = bjDay()): { calls: number; costCny: number; inputTokens: number; outputTokens: number } {
  const rows = readJsonl<UsageRow>(paths.dayFile("llm-usage", day));
  return rows.reduce((a, r) => ({ calls: a.calls + 1, costCny: a.costCny + r.costCny, inputTokens: a.inputTokens + r.inputTokens, outputTokens: a.outputTokens + r.outputTokens }),
    { calls: 0, costCny: 0, inputTokens: 0, outputTokens: 0 });
}

/** 从模型输出里取出 JSON（容忍 ```json 包裹或前后多余文字）。 */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
  const raw = (fenced ?? text).trim();
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(raw.slice(start, end + 1));
    throw new Error(`不是 JSON：${raw.slice(0, 120)}`);
  }
}

export async function callJson<T>(step: string, messages: Message[], opts: CallOptions = {}): Promise<{ data: T; model: string; cached: boolean }> {
  const m = resolveModel(step, opts.preset);
  const body: Record<string, unknown> = {
    model: m.model,
    messages,
    temperature: opts.temperature ?? 0.2,
    max_tokens: opts.maxTokens ?? 1200,
    ...(m.preset.jsonMode ? { response_format: { type: "json_object" } } : {}),
    ...(m.preset.extra ?? {}),
  };
  const key = sha256(stableJson({ url: m.url, body, variant: opts.variant ?? "" }));
  const cacheFile = paths.cache("llm", key.slice(0, 2), `${key}.json`);
  if (existsSync(cacheFile)) {
    return { data: JSON.parse(readFileSync(cacheFile, "utf8")).data as T, model: m.model, cached: true };
  }
  const budget = loadSelection().budget;
  const usage = todayUsage();
  if (usage.calls >= budget.maxLlmCallsPerDay) throw new BudgetExceeded(`今天的模型调用已达上限 ${budget.maxLlmCallsPerDay} 次`);
  if (usage.costCny >= budget.maxCostPerDayCny) throw new BudgetExceeded(`今天的估算花费已达上限 ${budget.maxCostPerDayCny} 元`);

  let attemptMessages = messages;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await transport({ url: m.url, apiKey: m.apiKey, body: { ...body, messages: attemptMessages } });
    const price = m.preset.priceCnyPerMTok;
    const costCny = price ? (res.inputTokens * price.input + res.outputTokens * price.output) / 1e6 : 0;
    appendJsonl(paths.dayFile("llm-usage", bjDay()), [{ at: new Date().toISOString(), step, model: m.model, inputTokens: res.inputTokens, outputTokens: res.outputTokens, costCny } satisfies UsageRow]);
    try {
      const data = extractJson(res.content) as T;
      writeJson(cacheFile, { at: new Date().toISOString(), step, model: m.model, data });
      return { data, model: m.model, cached: false };
    } catch {
      attemptMessages = [...messages, { role: "assistant", content: res.content }, { role: "user", content: "上面的输出不是合法 JSON。只输出符合要求的 JSON 对象，不要任何其他文字。" }];
    }
  }
  throw new Error(`${step}：模型两次都没有返回合法 JSON`);
}
