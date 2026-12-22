// ⑦ 发布：把当天日报放进公众号草稿箱。状态记在 data/state/publish.json，每期只放一次（幂等）；
// 失败会记下原因，之后每轮 tick 重试，直到当天达到次数上限。
import { join } from "node:path";
import { readJson, writeJson, writeText } from "../lib/jsonl.ts";
import { log } from "../lib/log.ts";
import { paths } from "../lib/paths.ts";
import { sha256, shortHash, stableJson } from "../lib/ids.ts";
import type { Edition } from "../compose/index.ts";
import { isSpecialty, readSpecialty } from "../lib/specialty.ts";
import { buildArticle, buildSpecialtyArticle, previewPage, type WechatStyle } from "./wechat-html.ts";
import { addDraft, deleteDraft, proxyProblem, uploadPermanentImage } from "./wechat-api.ts";
import { readFileSync, existsSync } from "node:fs";

export interface WechatDelivery {
  /** manual：系统只放草稿，由 ZL 在订阅号助手确认；sendAt 是目标群发时间，不触发自动群发。 */
  mode: "manual";
  sendAt: string;
  timezone: string;
}

export interface PublishConfig {
  wechat: WechatStyle & { enabled: boolean; cover: string; openComment: boolean; maxAttemptsPerDay: number; delivery?: WechatDelivery };
}

const DEFAULT_DELIVERY: WechatDelivery = { mode: "manual", sendAt: "09:00", timezone: "Asia/Shanghai" };

export interface PublishRow {
  day: string;
  status: "drafted" | "failed" | "skipped";
  title?: string;
  mediaId?: string;
  contentHash?: string;
  draftedAt?: string;
  attempts: number;
  lastAttemptAt?: string;
  lastError?: string;
}

const stateFile = () => paths.state("publish.json");
const coverStateFile = () => paths.state("wechat.json");

export const loadPublishConfig = (): PublishConfig => readJson<PublishConfig>(paths.config("publish.json"), {
  wechat: { enabled: false, author: "外科器械日报", titleStyle: "dated", cover: "assets/wechat-cover.png", openComment: true, maxAttemptsPerDay: 6 },
});

/** 每日推送规则的唯一读取入口；旧配置没有 delivery 时使用当前默认规则。 */
export function wechatDelivery(cfg = loadPublishConfig()): WechatDelivery {
  const delivery = cfg.wechat.delivery ?? DEFAULT_DELIVERY;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(delivery.sendAt)) {
    throw new Error(`config/publish.json 的 wechat.delivery.sendAt 必须是 HH:mm，当前为 ${delivery.sendAt}`);
  }
  return delivery;
}

export const previewFile = (day: string) => join(paths.root, "daily-feed", "wechat", `${day}.html`);

export function publishRow(day: string): PublishRow | undefined {
  return readJson<Record<string, PublishRow>>(stateFile(), {})[day];
}

function saveRow(row: PublishRow) {
  const all = readJson<Record<string, PublishRow>>(stateFile(), {});
  all[row.day] = row;
  writeJson(stateFile(), all);
}

/** tick 用：今天这期是否还需要（再）放草稿。 */
export function needsDraft(day: string, cfg = loadPublishConfig()): boolean {
  if (!cfg.wechat.enabled) return false;
  const row = publishRow(day);
  if (!row) return true;
  return row.status === "failed" && row.attempts < cfg.wechat.maxAttemptsPerDay;
}

/** 封面上传一次，按文件内容哈希记住 media_id；换了封面图会自动重新上传。 */
async function ensureCover(file: string): Promise<string> {
  const abs = file.startsWith("/") ? file : join(paths.root, file);
  if (!existsSync(abs)) throw new Error(`封面文件不存在：${abs}`);
  const hash = sha256(readFileSync(abs).toString("base64")).slice(0, 16);
  const state = readJson<{ covers: Record<string, { mediaId: string; uploadedAt: string; file: string }> }>(coverStateFile(), { covers: {} });
  const hit = state.covers[hash];
  if (hit) return hit.mediaId;
  const { mediaId } = await uploadPermanentImage(abs);
  state.covers[hash] = { mediaId, uploadedAt: new Date().toISOString(), file };
  writeJson(coverStateFile(), state);
  log.info(`[publish] 封面已上传为永久素材：${file}`);
  return mediaId;
}

export function readEdition(day: string): Edition {
  const file = paths.dailyFeed(day, "json");
  if (!existsSync(file)) throw new Error(`第 ${day} 期还没有生成：${file}`);
  return JSON.parse(readFileSync(file, "utf8")) as Edition;
}

/**
 * 生成公众号图文并放进草稿箱。
 * dryRun：只生成本地预览（daily-feed/wechat/DAY.html），不碰微信。
 * force：这一期已放过也重放（先删掉旧草稿，避免草稿箱里出现两份）。
 */
export async function publishDraft(day: string, opts: { dryRun?: boolean; force?: boolean } = {}): Promise<PublishRow> {
  const cfg = loadPublishConfig();
  const ed = isSpecialty(day) ? null : readEdition(day);
  const article = ed ? buildArticle(ed, cfg.wechat) : buildSpecialtyArticle(readSpecialty(day), cfg.wechat);
  writeText(previewFile(day), previewPage(article));
  const prev = publishRow(day);
  const base: PublishRow = { day, status: "failed", attempts: (prev?.day === day && prev.status !== "drafted" ? prev.attempts : 0) };

  if (opts.dryRun) {
    log.info(`[publish] 预览已生成（未连接微信）：${previewFile(day)}｜标题：${article.title}｜正文 ${article.content.length} 字符`);
    return prev ?? { ...base, status: "skipped", title: article.title };
  }
  const empty = ed && !ed.headline && ed.flash.length === 0;
  if (empty) {
    const row: PublishRow = { ...base, status: "skipped", lastError: "这一期没有内容，不放草稿", lastAttemptAt: new Date().toISOString() };
    saveRow(row);
    log.warn(`[publish] 第 ${day} 期没有内容，跳过草稿`);
    return row;
  }
  if (prev?.status === "drafted" && !opts.force) {
    log.info(`[publish] 第 ${day} 期已在草稿箱（${prev.draftedAt}），跳过；要重放用 --force`);
    return prev;
  }

  const warn = proxyProblem();
  if (warn) log.warn(`[publish] ${warn}`);
  const attempt: PublishRow = { ...base, attempts: base.attempts + 1, lastAttemptAt: new Date().toISOString() };
  try {
    const thumb = await ensureCover(cfg.wechat.cover);
    if (opts.force && prev?.mediaId) {
      await deleteDraft(prev.mediaId).catch((err) => log.warn(`[publish] 旧草稿删除失败（可能已被手动删除或已群发）：${(err as Error).message.split("\n")[0]}`));
    }
    const mediaId = await addDraft({
      ...article, thumb_media_id: thumb,
      need_open_comment: cfg.wechat.openComment ? 1 : 0, only_fans_can_comment: 0,
    });
    const row: PublishRow = {
      ...attempt, status: "drafted", attempts: attempt.attempts, title: article.title, mediaId,
      contentHash: shortHash(stableJson(article)), draftedAt: new Date().toISOString(), lastError: undefined,
    };
    saveRow(row);
    log.info(`[publish] 第 ${day} 期已放进公众号草稿箱：${article.title}`);
    return row;
  } catch (err) {
    const msg = (err as Error).message;
    const row: PublishRow = { ...attempt, title: article.title, lastError: msg };
    saveRow(row);
    log.error(`[publish] 第 ${day} 期放草稿失败（第 ${row.attempts} 次）：${msg}`);
    return row;
  }
}
