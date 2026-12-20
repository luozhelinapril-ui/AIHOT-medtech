// 从仓库根目录调用专科 CLI。在临时副本跑无信源的两个工作日和周末，不读取密钥。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig, validate } from "../src/lib/config.ts";

test("general 与专科的模型、推理模式与单价一致，配置缺价时校验失败", async () => {
  const general = JSON.parse(await readFile("../config/models.json", "utf8"));
  const c = await loadConfig();
  const prices = c.selection.budget.conservativeCnyPerMillion;
  for (const step of ["write", "score", "structure"]) {
    const primary = general.presets[general.steps[step]];
    const preset = c.models.presets[c.models.steps[step]];
    assert(preset.model);
    assert.equal(preset.model, primary.model);
    assert.deepEqual(preset.extra?.thinking, primary.extra.thinking);
    assert.deepEqual(prices[preset.model], primary.priceCnyPerMTok);
  }
  c.selection.budget.conservativeCnyPerMillion = {};
  assert.throws(() => validate(c), /预算单价/);
});

test("根目录调用 daily 与重跑只写 specialty，周末不出刊", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "specialty-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sub = path.join(root, "specialty");
  for (const dir of ["src", "prompts", "config"]) await cp(dir, path.join(sub, dir), { recursive: true });
  await symlink(path.resolve("node_modules"), path.join(sub, "node_modules"), "dir");
  const sources = path.join(sub, "config/sources.json");
  const fixture = JSON.parse(await readFile(sources, "utf8"));
  for (const source of fixture.sources) source.status = "probe";
  await writeFile(sources, JSON.stringify(fixture));
  const isolated = ["data", "daily-feed", ".cache"];
  for (const dir of isolated) await mkdir(path.join(root, dir));
  const run = (date: string) => execFileSync(process.execPath,
    ["specialty/src/run.ts", "daily", "--date", date],
    { cwd: root, env: {}, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
  const friday = run("2026-12-18");
  assert.match(friday, /周五/);
  assert.equal(run("2026-12-18"), friday);
  run("2026-12-19");
  assert.match(run("2026-12-21"), /周一/);
  const issues = await readdir(path.join(sub, "daily-feed/2026"));
  assert.equal(issues.length, 2);
  for (const issue of issues) await readFile(path.join(sub, "daily-feed/2026", issue, "complete.json"));
  await readFile(path.join(sub, "data/health/2026-12-19/latest.json"));
  for (const dir of isolated) assert.deepEqual(await readdir(path.join(root, dir)), []);
});
