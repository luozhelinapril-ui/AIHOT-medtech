// 公众号接入自检（只读，不新建草稿）：npm run wechat:check
// 依次检查：.env 密钥 → 代理设置 → 能否取到 access_token（IP 白名单）→ 能否读草稿箱（草稿接口权限）→ 封面文件。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../src/lib/paths.ts";
import { loadPublishConfig } from "../src/publish/index.ts";
import { accessToken, credentials, draftCount, proxyProblem, WechatError } from "../src/publish/wechat-api.ts";

const ok = (m: string) => console.log(`✅ ${m}`);
const bad = (m: string) => console.log(`❌ ${m}`);
let failed = false;

const cfg = loadPublishConfig();
console.log(`config/publish.json：自动放草稿 ${cfg.wechat.enabled ? "已开启" : "未开启（自检通过后把 enabled 改成 true）"}`);

try {
  const { appid } = credentials();
  ok(`已配置 AppID ${appid.slice(0, 4)}…${appid.slice(-4)}`);
} catch (err) {
  bad((err as Error).message);
  process.exit(1);
}

const proxy = proxyProblem();
if (proxy) { bad(proxy); failed = true; } else ok("代理设置没问题（微信接口直连）");

try {
  await accessToken(true);
  ok("取到 access_token：AppSecret 正确，本机 IP 在白名单里");
} catch (err) {
  bad((err as Error).message);
  if (err instanceof WechatError && err.code === 40164) console.log("   提示：家庭宽带的公网 IP 可能会变；变了以后这里会再次报 40164，按同样方法更新白名单。");
  process.exit(1);
}

try {
  const n = await draftCount();
  ok(`草稿接口可用（草稿箱现有 ${n} 篇）`);
} catch (err) {
  bad(`草稿接口不可用：${(err as Error).message}`);
  failed = true;
}

const cover = cfg.wechat.cover.startsWith("/") ? cfg.wechat.cover : join(paths.root, cfg.wechat.cover);
if (existsSync(cover)) ok(`封面文件存在：${cfg.wechat.cover}`); else { bad(`封面文件不存在：${cover}`); failed = true; }

console.log(failed ? "\n有未通过的项目，按提示处理后重跑。" : "\n全部通过。下一步：npm run publish -- --day <某一期> 实际放一篇草稿，到手机「订阅号助手」里看效果。");
process.exitCode = failed ? 1 : 0;
