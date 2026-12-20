Reality version: W13 | Last verified: 2026-11-21 by Codex

# 公众号发布与微信反馈

## 一、整体做法（D-015、D-016、D-023、D-024、D-025）

```
launchd 每 30 分钟 tick
  周一至周五 07:45 后出刊 → compose → ⑦ publish：生成公众号图文 → 放进草稿箱 → git 备份
                          （失败记原因，之后每轮 tick 重试，每天最多 6 次）
Hermes（微信机器人，常驻）：工作日北京时间 08:40 提醒检查草稿；ZL 主动发消息时仍可记反馈
  ZL 在微信回：👍2 / 👎5 太水 / 3 改80 / 漏了 <链接> → npm run -s feedback … → judgments.jsonl
周一至周五 09:00（北京时间）：ZL 在手机「订阅号助手」检查当天草稿 → 发表 → 开启群发通知 → 确认
```

- **当前正式流程是方案一：自动草稿 + 人工群发**。公众号正文从日报 JSON 单独生成，只含读者内容；“待你决定”“系统状况”“本周编辑建议”和邮件回复说明只追加在邮件版，不进公众号。
- **出刊日期由 `config/selection.json` 的 `edition.weekdays` 控制，渠道和目标时间由 `config/publish.json` 管理**：`wechat.enabled` 控制自动放草稿；`wechat.delivery` 定义人工确认模式、目标时间 09:00 和北京时间；`email.enabled=false` 表示邮件已停止。改目标时间只需改 `wechat.delivery.sendAt`，`npm run status` 与简报会读取新值；若改得较多，记得同时按上表倒排出刊 `publishAt`（`config/selection.json`）与部署窗口 `freeze`（`config/ops.json`）。
- **工作日的手机操作**：打开「订阅号助手」→ 发表 → 草稿箱 → 当天日报 → 预览检查 → 发表 → 开启群发通知 → 确认。若发表页有“定时”选项，可将当天草稿定时到 09:00；没有则在 09:00 手动确认。
- **为什么不全自动群发**：本号是未认证企业号。微信自 2025-07 起回收了个人主体、未认证企业号的“发布 / 群发”接口；草稿箱接口目前文档未标注需要认证，以 `npm run wechat:check` 实测为准。手动群发正好是人工把关：AI 写的医疗器械内容，发出前过一眼。
- **邮件已停止**：ZL 于 2026-11-03 确认 11 月 3 日日报真实群发成功，`email.enabled` 已关闭。
- **以后想全自动**：完成企业认证（蓝 V）后，可以在 publish 之后加“群发”一步，另行确认后再做。
- **Hermes 只做遥控器**：它只能运行 `ops/hermes/aihot-medtech/SKILL.md` 列出的命令，不写日报、不碰微信密钥、不群发。

## 一之二、倒排时间表（D-025）

| 时刻（北京时间） | 事项 | 谁做 |
|---|---|---|
| 06:30 | 部署窗口开始（`config/ops.json` 的 `freeze`）：不自动落地换文件类编辑建议 | 系统 |
| 06:45–07:45 | 预采集：出刊前 60 分钟内每轮 tick 都采集 + 判断 | 系统 |
| 07:45 | 出刊：采集收尾 → 判断 → 编排 → 放草稿 → 本地 git 提交（tick 30 分钟一跳，最晚约 08:14 触发，本身约 2 分钟） | 系统 |
| 08:15 | 草稿最晚就绪；首轮失败由后续 tick 重试 | 系统 |
| 08:15–09:00 | 手机预览当天的草稿 | ZL |
| 09:00 | 发表 + 开启群发通知 = 真正推送 | ZL |
| 09:00 | 部署窗口结束；评测、收件箱、每 2 小时常规采集恢复 | 系统 |

**08:40 的微信提醒**：Hermes 周一至周五这时把 `npm run brief` 的原文发到微信。若这一期**没有任何条目过门槛**（空刊，或不放草稿），会在简报后面自动附上 `npm run shortlist` 的前 12 条候选（分数、中文概要、信源、条目 ID）；ZL 回编号后，Hermes 用 `compose --only` 出刊并放草稿，ZL 再按 09:00（或当时）去发表（D-027）。

## 二、一次性设置（ZL）

### 1. 公众号后台（约 5 分钟）
1. 公众号后台 → 设置与开发 → **开发接口管理**：记下 AppID，生成/重置 AppSecret。
2. 同页 **IP 白名单**：加入 Mac Mini 的公网 IP。不知道 IP 时先跳过，第 3 步的报错信息里会显示微信看到的 IP。
3. 把 AppID、AppSecret 填进项目 `.env` 的 `WECHAT_APPID`、`WECHAT_APPSECRET`。

### 2. 网络注意
- 微信接口必须**直连**：开着代理时，`.env` 的 `NO_PROXY` 要包含 `api.weixin.qq.com`；Clash 开 TUN / 增强模式时，确认规则里 `qq.com` 走 DIRECT（报错里的 IP 如果是境外 IP，就是走了代理）。
- 家庭宽带的公网 IP 可能会变。变了以后放草稿会报 40164，简报里会显示原因；到后台更新白名单即可，tick 会自动重试。频繁变化的话，再考虑租一台固定 IP 的国内云服务器做发布中转（TODO）。

### 3. 自检与首次放草稿
```bash
npm run wechat:check                         # 只读：密钥、代理、白名单、草稿接口、封面
npm run publish -- --day 2026-10-26 --dry-run   # 只生成本地预览 daily-feed/wechat/2026-10-26.html
npm run publish -- --day 2026-10-26             # 真正放进草稿箱
```
到手机「订阅号助手」→ 草稿箱，看排版和封面。满意后把 `config/publish.json` 的 `enabled` 改成 `true`，之后每天出刊会自动放草稿。

### 4. Hermes（微信机器人）
1. 按 Hermes 官方文档在 Mac Mini 上安装，并在安装向导里配置模型（可以复用 DeepSeek 的 key）。
2. `hermes gateway setup` → 选 **Weixin** → 用手机微信扫码。会生成一个机器人身份（不是你的微信号本身），之后你**私聊这个机器人**。
3. 在 `~/.hermes/.env` 设置 `WEIXIN_ALLOWED_USERS=<你的发送者 ID>`（ID 从 `~/.hermes/logs/gateway.log` 里第一条消息找），只允许你一个人使用；设置 `WEIXIN_HOME_CHANNEL=<你和机器人的会话 ID>`，用于定时推送。
4. 安装技能：`cp -R ops/hermes/aihot-medtech ~/.hermes/skills/`
5. `hermes gateway install && hermes gateway start`（装成 launchd 常驻服务，开机自启）。
6. （2026-10-27 已停用，D-021）原来在微信里对机器人说：
   > 周一至周五北京时间 08:40，在 项目根目录运行 `npm run -s brief`，把输出原文发给我，不要改写。

   如果 Mac 的系统时区不是北京时间，Hermes 可能按本机时间理解，建好后让它把定时任务列出来核对一下时间。

**Hermes 的已知限制**：微信登录会过期（日志出现 `errcode=-14`），需要重新运行 `hermes gateway setup` 扫码；机器人要先收到过你的消息才能主动给你发消息，长时间没聊天后主动推送可能失败，这时给它发一句话即可恢复。

## 三、命令一览

| 命令 | 作用 |
|---|---|
| `npm run publish [-- --day D --dry-run --force]` | 放草稿（`--force` 先删旧草稿再重放） |
| `npm run compose -- --day D --only <id,id>` | 只用 ZL 指定的条目出刊（补文案、绕开范围与门槛，D-026）；之后照常 `publish` |
| `npm run shortlist [-- --day D --n 12]` | 空刊日候选清单：窗口内已评分的前 N 条（只读，不调模型，D-027） |
| `npm run email [-- --day D --dry-run --force]` | 发到邮箱（`--force` 已发过也再发） |
| `npm run inbox` | 立即查一次收件箱，处理邮件回复 |
| `npm run proposals [-- list]` | 待你决定的事项与状态 |
| `npm run brief [-- --day D]` | 给微信的纯文本简报（含草稿状态与编号） |
| `npm run feedback -- up\|down <n> [--note 说明]` | 👍 / 👎 |
| `npm run feedback -- rescore <n> <分数>` | 改分 |
| `npm run feedback -- missed <链接> [--note 说明]` | 漏了 |
| `npm run feedback -- recent` | 最近 10 条反馈 |
| `npm run wechat:check` | 公众号接入自检（只读） |
| `npm run status` | 今天出刊、采集、模型用量、草稿状态 |

## 四、文件

- `src/publish/wechat-html.ts`：JSON 正本 → 内联样式 HTML、标题（固定“刊名｜日期”，如「外科器械日报｜11月11日」；W12/D-028）、摘要（≤120 字）
- `src/publish/wechat-api.ts`：stable_token、永久图片素材、草稿新建/删除/计数；常见错误码给中文提示
- `src/publish/index.ts`：放草稿的状态与重试（`data/state/publish.json`）、封面 media_id 记录（`data/state/wechat.json`）
- `src/publish/brief.ts`、`src/feedback/cli.ts`：简报与反馈
- `assets/wechat-cover.png`：封面（2.35:1，1:1 裁剪后标题仍完整）；换图后会自动重新上传
- `ops/hermes/aihot-medtech/SKILL.md`：Hermes 能做什么、不能做什么
- 本地预览：`daily-feed/wechat/YYYY-MM-DD.html`

## 六、邮件推送（W3.1，D-020）

邮件推送已于 2026-11-03 停止（D-023），开关为 `config/publish.json` 的 `email.enabled=false`。历史实现仍保留：邮件正文是公众号版排版，后附“待你决定”“系统状况”和回复格式；如需恢复，必须经 ZL 确认后再打开。

**一次性设置（约 3 分钟，以 iCloud 邮箱为例）**
1. 打开 https://account.apple.com → 登录与安全 → **App 专用密码** → 生成一个，名字写 `aihot-medtech`。
2. 在项目 `.env` 里填（参考 `.env.example`）：
   ```
   SMTP_HOST=smtp.mail.me.com
   SMTP_PORT=587
   SMTP_USER=你的iCloud邮箱
   SMTP_PASS=刚生成的App专用密码
   EMAIL_TO=收件邮箱（多个用逗号分隔）
   ```
   用 Gmail：`smtp.gmail.com`、587、Google 账号的“应用专用密码”；QQ 邮箱：`smtp.qq.com`、465、邮箱设置里的“授权码”。
3. 试发：`npm run email -- --day 2026-10-26 --force`，几秒内应收到。`npm run doctor` 里“邮件推送已配置”为 ✅。

- 只用 TLS（465 直接 TLS，587 必须支持 STARTTLS，否则拒绝发送），密码不写日志、失败原因里会打码。
- SMTP 不走 `HTTPS_PROXY`；Clash 开 TUN 模式时，确认邮件服务器能直连或走代理都可以。
- 本地预览：`daily-feed/email/YYYY-MM-DD.html`（`npm run email -- --dry-run`）。

## 七、回复邮件做反馈与拍板（W6，D-022）

直接回复当天的日报邮件，每行一条（编号就是日报里的 [n]）：

| 写法 | 意思 |
|---|---|
| `👍2` 或 `+2`（可以 `👍2,3`） | 值得看 |
| `👎5 太水` 或 `-5` | 不该进日报（后面可以写原因） |
| `3 改80` | 这条应该是 80 分 |
| `漏了 https://… 说明` | 应该入选却没有（会自动诊断卡在哪一步） |
| `同意 P1` / `不同意 P2 理由` | 对“待你决定”表态 |
| `补发 10-28` | 重发那一期的邮件 |

- 系统随采集轮次查收件箱（平时每 2 小时，出刊前 1 小时每轮），处理完马上回一封“已收到”回执；下一封日报开头也会汇总。
- 只处理你本人（`EMAIL_TO`，或 `.env` 里另设的 `EMAIL_FEEDBACK_FROM`）对日报邮件的回复；引用原信、签名之后的内容不读。不需要另外设置：用的就是发信的 iCloud 账号和 App 专用密码（`imap.mail.me.com:993`，可用 `IMAP_HOST` / `IMAP_PORT` 覆盖）。
- 只读：不标已读、不删信。微信 Hermes 仍可作为备用入口（D-016）。

## 五、已知风险

- 草稿接口对未认证号的可用性以实测为准；若也被收回（报 48001），退路是：每天生成预览 HTML，手工复制进后台，或完成认证。
- 家庭 IP 变化 → 40164，需手动更新白名单。
- Hermes 的微信登录会过期；Mac 关机时 Hermes 和日报都会停（计划加一个不依赖 Mac 的云端看门狗，见 TODO）。
- 读者侧数据（阅读、点赞、留言）的接口大多需要认证，暂不接入。
- 邮件回复：如果 iCloud 把你的回复归到别的文件夹（不在收件箱），系统看不到；`npm run status` 里能看到“上次查看”时间和错误。
- 邮件：第一次可能进垃圾箱（发件人是你自己时一般不会）；App 专用密码在改 Apple ID 密码后会失效，需重新生成。
