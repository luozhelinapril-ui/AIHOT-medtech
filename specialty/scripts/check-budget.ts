// node scripts/check-budget.ts。全部账本、请求意图、缓存放入临时目录，不读取 .env。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ModelClient, ModelError, type ModelClientOptions } from "../src/judge/model.ts";
import { loadConfig } from "../src/lib/config.ts";
import { acquireLock } from "../src/lib/lock.ts";
import { sha256 } from "../src/lib/fsx.ts";

const { models, selection: { budget } } = await loadConfig();
const preset = models.presets[models.steps.write];
const model = preset.modelEnv ? process.env[preset.modelEnv] : preset.model;
assert(model && budget.conservativeCnyPerMillion[model], "生产写作模型应配置保守单价");
const rates = budget.conservativeCnyPerMillion[model];
const cost = (input: number, output: number) => (input * rates.input + output * rates.output) / 1_000_000;
const reserved = (request: string) => cost(Buffer.byteLength(request), budget.maxOutputTokens);
const close = (actual: number, expected: number) => assert(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);
const usage = { prompt_tokens: 72, completion_tokens: 18 };
const actualCost = cost(usage.prompt_tokens, usage.completion_tokens);
const good = () => Response.json({ choices: [{ message: { content: '{"ok":true}' } }], usage });
const valid = (value: unknown): value is { ok: true } => (value as { ok?: boolean } | null)?.ok === true;
const errorCode = (code: ModelError["code"]) => (error: unknown) => error instanceof ModelError && error.code === code;

// 保留生产模型路由和预算，改用仅当前进程可见的占位变量，并禁用实际网络。
const root = await mkdtemp(path.join(tmpdir(), "aihot-check-budget-"));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail("预算回归禁止访问真实网络");
preset.apiKeyEnv = "AIHOT_TEST_" + randomUUID();
process.env[preset.apiKeyEnv] = randomUUID();
after(async () => {
  delete process.env[preset.apiKeyEnv];
  globalThis.fetch = originalFetch;
  await rm(root, { recursive: true, force: true });
});

const day = "2026-12-18";
const now = () => new Date(day + "T15:59:59Z");
type Override = Pick<ModelClientOptions, "now" | "offline" | "budget" | "maxCallsPerDay" | "allowUnknownRetry">;

function fixture(name: string) {
  const cacheDir = path.join(root, name, "cache");
  const budgetDir = path.join(root, name, "ledger");
  const file = (date: string) => path.join(budgetDir, date + ".json");
  const requests: string[] = [];
  const ledger = async (date = day) => JSON.parse(await readFile(file(date), "utf8"));
  const seed = async (fields: Record<string, number>) => {
    await mkdir(budgetDir, { recursive: true });
    await writeFile(file(day), JSON.stringify({ date: day, calls: 0, reserved: 0, promptTokens: 0, completionTokens: 0, unknownCharges: 0, ...fields }));
  };
  function call(input: string, respond: () => Response | Promise<Response> = good, overrides: Override = {}) {
    const client = new ModelClient({
      models, cacheDir, budgetDir, budget, now, ...overrides,
      fetchImpl: async (_, init) => {
        requests.push(String(init?.body));
        return respond();
      }
    });
    return client.callJson("write", "本地预算回归", input, valid);
  }
  return { call, requests, seed, ledger, cacheDir, budgetDir };
}

test("深度版按写稿与核验分账，缓存、旧请求和无用量响应均可追踪", async () => {
  const f = fixture("brief-usage");
  const client = new ModelClient({ models, cacheDir: f.cacheDir, budgetDir: f.budgetDir, budget, now,
    fetchImpl: async (_, init) => {
      const body = String(init?.body);
      if (body.includes("丢失")) throw new Error("测试响应丢失");
      if (body.includes("缺用量")) return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
      return good();
    } });
  const prompt = "短稿回归";
  assert(!await client.hasRequest("score", prompt, "正文"));
  await client.callJson("write", prompt, "材料", valid, "write");
  await client.callJson("score", prompt, "正文", valid, "verify");
  assert(await client.hasRequest("score", prompt, "正文"));
  assert((await client.callJson("score", prompt, "正文", valid, "verify")).cacheHit);
  await client.callJson("score", prompt, "缺用量", valid, "verify");
  await assert.rejects(client.callJson("score", prompt, "丢失", valid, "verify"), errorCode("UNKNOWN_CHARGE"));
  assert(await client.hasRequest("score", prompt, "丢失"));
  const ledger = await f.ledger();
  assert.equal(ledger.calls, 4);
  assert.equal(ledger.promptTokens, 144);
  assert.equal(ledger.completionTokens, 36);
  assert.deepEqual(ledger.briefUsage.write, { calls: 1, promptTokens: 72, completionTokens: 18, missingUsage: 0 });
  assert.deepEqual(ledger.briefUsage.verify, { calls: 3, promptTokens: 72, completionTokens: 18, missingUsage: 2 });
});

test("生产模型与输出上限正确，旧账本补计，按实际用量结算，重跑只命中缓存", async () => {
  const f = fixture("usage");
  await f.seed({ calls: 1, promptTokens: 100, completionTokens: 10 });
  let held = 0;
  const first = await f.call("样本", async () => {
    held = (await f.ledger()).reservedCny;
    return good();
  });
  assert.equal(first.cacheHit, false);
  const request = JSON.parse(f.requests[0]);
  assert.equal(request.model, model);
  assert.deepEqual(request.thinking, { type: "disabled" });
  assert.equal(request.max_tokens, budget.maxOutputTokens);
  close(held, reserved(f.requests[0]));
  const settled = await f.ledger();
  assert.equal(settled.calls, 2);
  assert.equal(settled.reserved, 0);
  close(settled.reservedCny, 0);
  close(settled.estimatedCny, cost(100, 10) + actualCost);
  assert((await f.call("样本", good, { offline: true })).cacheHit);
  await assert.rejects(f.call("未缓存", good, { offline: true }), errorCode("KEY_MISSING"));
  await writeFile(path.join(f.cacheDir, first.requestId + ".json"), "{}");
  await assert.rejects(f.call("样本"), errorCode("INVALID_OUTPUT"));
  assert.deepEqual(await f.ledger(), settled);
  assert.equal(f.requests.length, 1);
});

test("迁移保留旧请求的真实模型和未决保护，新输入只走新模型", async () => {
  const f = fixture("migration");
  const previous = preset.legacyCacheModel;
  assert(previous && previous !== model);
  const prompt = "本地预算回归";
  const id = (input: string) => sha256(JSON.stringify({ model: previous, prompt, input, temperature: 0 }));
  await mkdir(f.cacheDir, { recursive: true });
  await writeFile(path.join(f.cacheDir, id("旧稿") + ".json"), JSON.stringify({ ok: true }));
  await writeFile(path.join(f.cacheDir, id("未决") + ".intent.json"), "{}");
  const old = await f.call("旧稿");
  assert(old.cacheHit && old.model === previous && old.requestId === id("旧稿"));
  await assert.rejects(f.call("未决"), errorCode("UNKNOWN_CHARGE"));
  assert.equal(f.requests.length, 0);
  assert.equal((await f.call("旧稿有修改")).model, model);
  assert.equal(f.requests.length, 1);
  assert.equal((await f.ledger()).calls, 1);
});

test("四个并发请求只剩一次额度，外部参数无法放宽总上限，北京时间零时重置", async () => {
  const f = fixture("quota");
  await f.seed({ calls: budget.maxLlmCallsPerDay - 1 });
  const results = await Promise.allSettled(["甲", "乙", "丙", "丁"].map(s => f.call(s, good, { maxCallsPerDay: budget.maxLlmCallsPerDay + 100 })));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  for (const r of results) if (r.status === "rejected") assert(errorCode("BUDGET_EXCEEDED")(r.reason));
  assert.equal(f.requests.length, 1);
  assert.equal((await f.ledger()).calls, budget.maxLlmCallsPerDay);
  await f.call("次日", good, { now: () => new Date(day + "T16:00:00Z") });
  assert.equal((await f.ledger("2026-12-19")).calls, 1);
});

test("单价缺失时停止请求，金额上限包含在途预留，结算后可使用余额", async () => {
  const f = fixture("money");
  const unpriced = { ...budget, conservativeCnyPerMillion: {} };
  await assert.rejects(f.call("甲", good, { budget: unpriced }), errorCode("BUDGET_EXCEEDED"));
  assert.equal(f.requests.length, 0);
  const probe = fixture("size");
  await probe.call("甲");
  const balance = budget.maxCostPerDayCny - 1.5 * reserved(probe.requests[0]);
  await f.seed({ estimatedCny: balance });
  await f.call("甲", async () => {
    await assert.rejects(f.call("乙"), errorCode("BUDGET_EXCEEDED"));
    return good();
  });
  await f.call("乙");
  assert.equal(f.requests.length, 2);
  close((await f.ledger()).estimatedCny, balance + 2 * actualCost);
});

test("同一输入遇到账本锁竞争，仅发出并记账一次，完成后可从缓存恢复", async () => {
  const f = fixture("collision");
  const lock = await acquireLock(f.budgetDir, "usage", "budget test");
  const results = Promise.allSettled(Array.from({ length: 4 }, () => f.call("同一输入", async () => {
    await delay(100);
    return good();
  })));
  try {
    await delay(75);
    assert.equal(f.requests.length, 0);
  } finally {
    await lock.release();
  }
  for (const r of await results) if (r.status === "rejected") assert(errorCode("UNKNOWN_CHARGE")(r.reason));
  assert((await f.call("同一输入")).cacheHit);
  assert.equal(f.requests.length, 1);
  const ledger = await f.ledger();
  assert.equal(ledger.calls, 1);
  assert.equal(ledger.reserved, 0);
  close(ledger.reservedCny, 0);
  close(ledger.estimatedCny, actualCost);
});

test("HTTP 429 释放预留，允许同一输入重试", async () => {
  const f = fixture("429");
  await assert.rejects(f.call("限流", () => new Response("", { status: 429 })), errorCode("HTTP"));
  const rejected = await f.ledger();
  assert.equal(rejected.reserved, 0);
  assert.equal(rejected.unknownCharges, 0);
  close(rejected.estimatedCny, 0);
  close(rejected.reservedCny, 0);
  assert(!(await f.call("限流")).cacheHit);
  assert.equal(f.requests.length, 2);
  close((await f.ledger()).estimatedCny, actualCost);
});

test("响应丢失或不可解析按未知收费保留整笔，不自动重试", async () => {
  const faults = [
    () => { throw new Error("模拟超时"); },
    () => new Response("", { status: 408 }),
    () => new Response("", { status: 503 }),
    () => new Response("{"),
    () => Response.json(null)
  ];
  for (const [i, fault] of faults.entries()) {
    const f = fixture("unknown-" + i);
    await assert.rejects(f.call("请求", fault), errorCode("UNKNOWN_CHARGE"));
    await assert.rejects(f.call("请求"), errorCode("UNKNOWN_CHARGE"));
    assert.equal(f.requests.length, 1);
    const ledger = await f.ledger();
    assert.equal(ledger.unknownCharges, 1);
    assert.equal(ledger.reserved, 0);
    close(ledger.estimatedCny, reserved(f.requests[0]));
    close(ledger.reservedCny, 0);
    await f.call("请求", good, { allowUnknownRetry: true });
    close((await f.ledger()).estimatedCny, ledger.estimatedCny + actualCost);
  }
});

test("缺失、负值或非数字用量均按预留全额计费", async () => {
  for (const [i, bad] of [undefined, { ...usage, prompt_tokens: -1 }, { ...usage, completion_tokens: "18" }].entries()) {
    const f = fixture("usage-" + i);
    await f.call("请求", () => Response.json({ choices: [{ message: { content: '{"ok":true}' } }], usage: bad }));
    const ledger = await f.ledger();
    assert(Number.isFinite(ledger.promptTokens) && ledger.promptTokens >= 0);
    assert(Number.isFinite(ledger.completionTokens) && ledger.completionTokens >= 0);
    close(ledger.estimatedCny, reserved(f.requests[0]));
  }
});
