// 模型调用：缓存幂等、请求意图、预算预留、429/超时恢复、unknown 不盲目重试。
// 旧模型键只用于读取已付费的相同请求和保护扣费未决的请求。
import path from "node:path";
import { readFile, writeFile, rm } from "node:fs/promises";
import { ensureDir, exists, sha256, writeJsonAtomic } from "../lib/fsx.ts";
import type { ModelsConfig, Selection } from "../lib/config.ts";
import { acquireLock } from "../lib/lock.ts";
import { setTimeout as delay } from "node:timers/promises";
import { beijingDate } from "../lib/time.ts";

export class ModelError extends Error {
  code: "KEY_MISSING" | "BUDGET_EXCEEDED" | "UNKNOWN_CHARGE" | "INVALID_OUTPUT" | "HTTP";
  constructor(code: ModelError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export interface ModelCallResult<T> {
  data: T;
  cacheHit: boolean;
  requestId: string;
  model: string;
}

type BriefStep = "write" | "verify";
interface BudgetLedger {
  // 已含在全局账本，仅用于拆看专科短稿和校对的真实消耗。缓存命中不计费用。
  briefUsage?: Partial<Record<BriefStep, { calls: number; promptTokens: number; completionTokens: number; missingUsage: number }>>;
  date: string;
  calls: number;
  reserved: number;
  estimatedCny?: number;
  reservedCny?: number;
  promptTokens: number;
  completionTokens: number;
  unknownCharges: number;
  updatedAt: string;
}

export interface ModelClientOptions {
  models: ModelsConfig;
  cacheDir?: string;
  budgetDir?: string;
  offline?: boolean;
  maxCallsPerDay?: number;
  budget?: Selection["budget"];
  fetchImpl?: typeof fetch;
  now?: () => Date;
  allowUnknownRetry?: boolean;
}

export class ModelClient {
  private options: ModelClientOptions;
  constructor(options: ModelClientOptions) {
    this.options = options;
  }

  private stagePreset(stage: string): { presetName: string; preset: ModelsConfig["presets"][string]; model: string } {
    const presetName = this.options.models.steps[stage] ?? "deepseek";
    const preset = this.options.models.presets[presetName];
    if (!preset) throw new ModelError("HTTP", `models.json 缺少 preset ${presetName}`);
    const model = preset.modelEnv ? process.env[preset.modelEnv] : preset.model;
    if (!model) throw new ModelError("KEY_MISSING", `未配置模型名 ${preset.modelEnv ?? presetName}`);
    return { presetName, preset, model };
  }

  private async updateLedger(file: string, change: (ledger: BudgetLedger) => void): Promise<void> {
    let lock;
    for (let attempt = 0; !lock; attempt++) {
      try {
        lock = await acquireLock(path.dirname(file), "usage", "model usage");
      } catch (error) {
        if (attempt >= 100 || !(error instanceof SyntaxError || String(error).includes("锁被占用") || (error as NodeJS.ErrnoException).code === "ENOENT")) throw error;
        await delay(20);
      }
    }
    try {
      const ledger: BudgetLedger = await exists(file)
        ? JSON.parse(await readFile(file, "utf8"))
        : { date: path.basename(file, ".json"), calls: 0, reserved: 0, promptTokens: 0, completionTokens: 0, unknownCharges: 0, updatedAt: "" };
      if (![ledger.calls, ledger.reserved, ledger.promptTokens, ledger.completionTokens, ledger.unknownCharges, ledger.estimatedCny ?? 0, ledger.reservedCny ?? 0]
        .every(value => Number.isFinite(value) && value >= 0)) throw new ModelError("BUDGET_EXCEEDED", "预算账本无效，保留待处理");
      change(ledger);
      ledger.updatedAt = new Date().toISOString();
      await writeJsonAtomic(file, ledger);
    } finally {
      await lock.release();
    }
  }

  private requests(stage: string, prompt: string, input: string) {
    const { preset, model } = this.stagePreset(stage);
    const cacheDir = this.options.cacheDir ?? path.join(".cache", "pilot-llm");
    const entry = (model: string, thinking?: { type: string }) => {
      const requestId = sha256(JSON.stringify({ model, prompt, input, temperature: 0, thinking }));
      return { model, requestId, resultFile: path.join(cacheDir, `${requestId}.json`),
        intentFile: path.join(cacheDir, `${requestId}.intent.json`) };
    };
    const keys = [entry(model, preset.extra?.thinking)];
    if (preset.legacyCacheModel) keys.push(entry(preset.legacyCacheModel));
    return { preset, cacheDir, keys };
  }

  // 切换输入编码时，优先复用同稿的旧完整校对。扣费未确认也必须沿用原请求的保护。
  async hasRequest(stage: string, prompt: string, input: string) {
    for (const { resultFile, intentFile } of this.requests(stage, prompt, input).keys) {
      if (await exists(resultFile) || await exists(intentFile)) return true;
    }
    return false;
  }

  async callJson<T>(stage: string, prompt: string, input: string, validate: (value: unknown) => value is T,
    briefStep?: BriefStep): Promise<ModelCallResult<T>> {
    const { preset, cacheDir, keys } = this.requests(stage, prompt, input);
    await ensureDir(cacheDir);
    for (const { model, requestId, resultFile, intentFile } of keys) {
      try {
        const cached: unknown = JSON.parse(await readFile(resultFile, "utf8"));
        if (!validate(cached)) throw new Error("缓存格式不符");
        return { data: cached, cacheHit: true, requestId, model };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new ModelError("INVALID_OUTPUT", `缓存读取或格式错误 ${requestId}，保留待核`);
      }
      if (!this.options.allowUnknownRetry && await exists(intentFile)) {
        throw new ModelError("UNKNOWN_CHARGE", `存在未确认的请求 ${requestId}，先用供应商账单核对`);
      }
    }
    const { model, requestId, resultFile, intentFile } = keys[0];
    if (this.options.offline) throw new ModelError("KEY_MISSING", `offline：缓存缺失 ${requestId}`);
    const apiKey = process.env[preset.apiKeyEnv];
    if (!apiKey) throw new ModelError("KEY_MISSING", `缺少 ${preset.apiKeyEnv}；将保持待处理，不用假数据替代`);
    const base = (preset.baseUrlEnv ? process.env[preset.baseUrlEnv] : undefined) ?? "https://api.deepseek.com";
    const budgetFile = path.join(this.options.budgetDir ?? path.join("data", "state", "budget"), `${beijingDate(this.options.now?.() ?? new Date())}.json`);
    const budget = this.options.budget;
    const maxCalls = Math.min(this.options.maxCallsPerDay ?? Infinity, budget?.maxLlmCallsPerDay ?? Infinity);
    const rates = budget?.conservativeCnyPerMillion?.[model];
    if (budget && (!rates || ![rates.input, rates.output].every(n => Number.isFinite(n) && n > 0))) {
      throw new ModelError("BUDGET_EXCEEDED", "缺少可用的模型计价上界，保留待处理");
    }
    const cost = (pin: number, pout: number) => rates ? (pin * rates.input + pout * rates.output) / 1_000_000 : 0;
    const body = JSON.stringify({ model, temperature: 0, thinking: preset.extra?.thinking, max_tokens: budget?.maxOutputTokens,
      response_format: { type: "json_object" }, messages: [{ role: "system", content: prompt }, { role: "user", content: input }] });
    // 输入按请求字节、输出按请求上限预留。未知用量保留整笔估算。
    const reserve = cost(Buffer.byteLength(body), budget?.maxOutputTokens ?? 0);
    await this.updateLedger(budgetFile, ledger => {
      ledger.estimatedCny ??= cost(ledger.promptTokens, ledger.completionTokens);
      ledger.reservedCny ??= 0;
      if (ledger.calls >= maxCalls || (budget && ledger.estimatedCny + ledger.reservedCny + reserve > budget.maxCostPerDayCny)) {
        throw new ModelError("BUDGET_EXCEEDED", "今日模型调用或金额预留已达上限，保留待处理");
      }
      ledger.calls++;
      ledger.reserved++;
      ledger.reservedCny += reserve;
    });
    const settle = async (usage?: { prompt_tokens?: number; completion_tokens?: number }, unknown = false, rejected = false, unsent = false) => {
      if (![usage?.prompt_tokens, usage?.completion_tokens].every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)) usage = undefined;
      await this.updateLedger(budgetFile, ledger => {
        if (unsent) ledger.calls--;
        ledger.reserved--;
        ledger.reservedCny = ledger.reserved === 0 ? 0 : Math.max(0, (ledger.reservedCny ?? 0) - reserve);
        if (unknown) ledger.unknownCharges++;
        if (briefStep && !rejected) {
          const byStep = ledger.briefUsage ??= {};
          const part = byStep[briefStep] ??= { calls: 0, promptTokens: 0, completionTokens: 0, missingUsage: 0 };
          part.calls++;
          part.promptTokens += usage?.prompt_tokens ?? 0;
          part.completionTokens += usage?.completion_tokens ?? 0;
          if (!usage) part.missingUsage++;
        }
        ledger.promptTokens += usage?.prompt_tokens ?? 0;
        ledger.completionTokens += usage?.completion_tokens ?? 0;
        const estimate = usage?.prompt_tokens != null && usage.completion_tokens != null
          ? cost(usage.prompt_tokens, usage.completion_tokens) : reserve;
        if (!rejected) ledger.estimatedCny = (ledger.estimatedCny ?? 0) + estimate;
      });
    };
    try {
      await writeFile(intentFile, JSON.stringify({ id: requestId, stage, model, createdAt: new Date().toISOString() }),
        { flag: this.options.allowUnknownRetry ? "w" : "wx" });
    } catch (error) {
      await settle(undefined, false, true, true);
      throw new ModelError("UNKNOWN_CHARGE", `无法独占请求 ${requestId}，避免重复付费`);
    }
    let response: Response;
    try {
      response = await (this.options.fetchImpl ?? fetch)(`${base.replace(/\/$/, "")}/chat/completions`, {
        method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body, signal: AbortSignal.timeout(90_000)
      });
    } catch {
      await settle(undefined, true);
      throw new ModelError("UNKNOWN_CHARGE", `请求 ${requestId} 响应丢失，计费状态未知`);
    }
    if (!response.ok) {
      const unknown = response.status >= 500 || response.status === 408;
      await settle(undefined, unknown, !unknown);
      if (!unknown) await rm(intentFile, { force: true });
      throw new ModelError(unknown ? "UNKNOWN_CHARGE" : "HTTP", `模型 HTTP ${response.status}`);
    }
    let payload: { choices?: Array<{ message?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    try {
      payload = (await response.json()) as typeof payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("无效响应");
    } catch (error) {
      await settle(undefined, true);
      throw new ModelError("UNKNOWN_CHARGE", `响应解析失败，计费状态未知：${String(error)}`);
    }
    const content = payload.choices?.[0]?.message?.content;
    await settle(payload.usage);
    if (!content) throw new ModelError("INVALID_OUTPUT", `模型返回空内容 ${requestId}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new ModelError("INVALID_OUTPUT", `模型返回非 JSON ${requestId}`);
    }
    if (parsed == null || !validate(parsed)) throw new ModelError("INVALID_OUTPUT", `模型输出结构不合法 ${requestId}`);
    await writeFile(resultFile, JSON.stringify(parsed), { flag: "wx" });
    return { data: parsed, cacheHit: false, requestId, model };
  }
}
