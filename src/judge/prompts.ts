// 读取 prompts/*.md 并填入变量。提示词的版本就是模板内容的哈希：改了提示词，之后的新判断自动记为新版本。
import { readFileSync } from "node:fs";
import { paths } from "../lib/paths.ts";
import { shortHash } from "../lib/ids.ts";

export interface Prompt { name: string; text: string; version: string }

const cache = new Map<string, Prompt>();

export function loadPrompt(name: string): Prompt {
  const hit = cache.get(name);
  if (hit) return hit;
  const text = readFileSync(paths.prompt(`${name}.md`), "utf8");
  const prompt = { name, text, version: shortHash(text, 8) };
  cache.set(name, prompt);
  return prompt;
}

export function render(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m);
}
