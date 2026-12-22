Reality version: W14 专科 v2.6 | Last verified: 2026-12-20 by Codex

北京时间 2026-12-23 起，根目录 tick 按综合动态、当日专科和快讯编排，08:00 截稿。公众号概览框以小字展示工作日专科排班。下文保留旧版独立运行说明。


当前实现入口是 `src/run.ts`，按阶段拆在 `src/collect/`、`src/enrich/`、`src/judge/`、`src/group/`、
`src/compose/`、`src/replay/`（由 compose 的 replay 模式承担）、`src/terms/`、`src/probe/`、`src/faults/`。
下文的相对路径以 `specialty/` 为起点。根目录命令读取根目录的 `.env`。可回放本地已有的早期 pilot 数据。当前在线模型请求统一经过 `src/judge/model.ts` 的缓存和预算检查。

## W14 模型迁移

专科与 general 对齐 Flash 设置，关闭思考模式。专科在加载配置时检查实际启用的模型是否都有有效单价。新请求按当前模型及推理参数独立缓存。旧请求按原模型名、提示词和输入精确匹配，返回旧模型身份，扣费未决时禁止自动重发。

已核验的深度稿先查当前记录。仅当当前记录不存在，才用 `config/models.json` 指定的原配置哈希重算旧稿索引。写稿与核验模型须同时匹配，稿件、原文、编号引文、提示词及篇幅仍须通过相同核验。判断、核验和出版记录保留在专科目录，回放结果不写入正式出版记忆。

## 手机阅读与商业核验（2026-12-19）

- `src/judge/commercial.ts` 先定位正文标题，再截取预算内的原文。实际交易、采购和器械安全先完成两轮判断，其他稿件随后按专题轮询。既有评分门槛和费用上限不变。`src/collect/rss.ts` 在试采模式从行业索引定位原始发布页，校验域名和原文时间。`extra.indexAt` 晚于截稿的候选不能提前入刊。落后于要闻窗口时按索引首次可见的全球窗口补入，仍受七日范围约束。
- `src/judge/markets.ts` 的地区归属保留在 `EditionItem.market`，含 region、basis、evidence 和可核实的 countries。监管、研究、登记、交易标的和商业化分别判定。只有同一交易的直接标的证据一致时才补充其他报道，记录 `marketSource`。
- `src/compose/highlights.ts` 先选本期专科的临床结果，再排已落地的商业动作、不同子专科的研究和准入。条目不足时可加入有实质进展的产品、最多两项招募中或已完成的技术研究。登记保留阶段，不推断疗效。`config/selection.json` 的 `report.mobile.depth` 定义②，目标 5–7 条、标题和正文共 500–800 个字符。头条上限 270，其他每条上限 140。超出全期上限时保留整条到归档，达不到目标时不凑数。来源、日期、序号和空行另计。
- `src/judge/briefs.ts` 仅处理入选且通过双评的候选。`src/judge/depth.ts` 按 `prompts/mobile-depth.md` 和 `prompts/depth-format.json` 写稿，另按 `prompts/verify-depth.md` 用一次独立请求对照编号原文。写稿和校对使用同一日账本，每条至多两轮，单次输出上限 800 token。`judge --date YYYY-MM-DD --briefs-only` 单独补稿，`--offline` 只读缓存。模型可以相同，独立校对本身不构成第二信源。
- `src/judge/depth-evidence.ts` 从原题、摘要或归档正文及可用的补核记录中定位证据。`data/verification/<week>/sources.jsonl` 是可选的逐条补核资料，保存稿件 ID、原网址、补核来源、公开日期 `availableBy`、实际核查时间 `checkedAt` 及事实摘要。按稿件和网址匹配，只用截稿前已公开的版本。`corrects` 表示补核纠正了旧稿。补核不改变入刊资格或采集源。若缺少补核，仍须逐段通过原文核验。
- `src/judge/brief-check.ts` 和 `depth-evidence.ts` 复查数字、单位、符号、分母、对照顺序、币种与上限、里程碑、选择权、测试条件和阶段。引文编号、稿件、依据、角色、配置及提示词绑定后追加到 `data/briefs/<week>/briefs.jsonl`。编排再次验证，未通过者只留原归档，不能用旧短稿回填。无 `depth` 的历史配置沿用旧版流程。
- v2.6 将本地检查提前。`preflightErrors` 在校对前对照完整编号材料检查数字和事实，过滤许可与批准混淆、研究设计错写、观察研究推断因果、待交割写成成交、交付写成完成装机等。校对后逐段复核引用范围。仅当引用已经覆盖事实但段落对应有误时，才用剩余的一轮重新核对原稿。不能跨段拼数，也不放宽原校验。
- `src/judge/review-input.ts` 用 `budget.reviewContext` 配置开头行数、匹配长度和短句长度。学术、登记和监管保留原有核验窗口的全部行。媒体和公司稿保留原题、补核资料、双评引文匹配句、数值、动作、否定、交易限制和相邻碎句。选中原句无法覆盖已知英文专名时回到完整材料。按来源归组，沿用原行号。当轮未发送的行号不能通过。
- `src/judge/model.ts` 优先复用旧版同稿、同模型、同提示词的完整校对缓存，未确认扣费的原请求仍受保护。新账本 `data/state/budget/<北京日期>.json` 的 `briefUsage.write`、`briefUsage.verify` 分列实际请求数、输入、输出和缺少用量的请求数。它们已计入原总账，不叠加收费，缓存命中不记为新请求。
- `Edition.briefCandidateIds` 为候选，`highlightIds` 是最终精选，`items` 维持完整三栏和跨日记忆。`internal/verification.json` 记录每条去向和已展示段落的数字、出处与行指纹。`coverage/summary.json` 另列核验条数、附补核来源条数和低于篇幅目标的期次。已核验但超出篇幅的稿件重跑时也会被识别。
- 工作日 `daily` 默认将纯文本写入标准输出，过程信息走标准错误流。`daily --json` 可取机器摘要。`compose` 和 `replay` 加 `--text` 可打印同一短稿。日刊和周回放的清单入口均为 `reader.txt`，`reader.html` 提供全文及器械安全，Markdown 在每条后附原文链接。`compose`、`replay` 与页面均不调用模型。

## 实际流水线（2026-12-19）

`daily --date YYYY-MM-DD` 按北京时间处理。先采集、补充商业报道正文，再判断跨科增量和本期专科缺项。周末只采集和判断。工作日执行单期原子出版，本地运行记录落在 `data/state/runs/<week>.jsonl`。未接外发时送达时间为空。


```
config/calendar.json（5 专题，滚动 7 天，窗口终点=专题日 08:00 北京时间）
        │
① collect  src/collect/
   RSS(feedUrls) · PubMed(esearch retstart + BCI 独立分支) · CT.gov(pageToken + 首次发布/更新双流) · web_list · openfda（试采）
   → 锁 data/state/locks/collect.lock（pid 存活校验）
   → data/raw/YYYY/MM/DD.jsonl（只追加；稳定 ID 去重）
   → data/snapshots/（原始响应，gitignore）· data/health/<date>/（解析数/分页/错误）· data/state/cursors/
② enrich  src/enrich/
   正文抓取 + 内容哈希 → data/enriched/YYYY/MM/DD.jsonl；失败保持待处理
③ judge   src/judge/
   预筛 → 商业或临床双评 → 达标的长论文补读结果段 → 逐段证据、数字与阶段复核
   → 规则结构化（eventType/specialties/technologies）→ data/judged/<week>/*.jsonl
   → 主读计划 → 写稿 → 对照编号原文逐段核验 → data/briefs/<week>/briefs.jsonl
④ group   src/group/
   试验号、监管事件号、交易双方、产品与术式、标题指纹 + 事件记忆 data/events/events.jsonl；同版本不重复，实质进展才升版本
⑤ compose src/compose/
   要闻 24 小时（周一 72 小时）与专题 7 天 → 主术式与质量规则 → 跨日版本去重 → 要闻、专科、前沿 + 头条
   → 内容状态 ready/no_qualifying_items；健康 complete/degraded/blocked
   → 目录暂存 + 原子 rename → daily-feed/<year>/<issueId>/{json,md,reader.txt,reader.html,internal,sources,complete}
   → 出版记忆 data/published/issues.jsonl
⑥ replay  冻结 pilot 或 --snapshot 归档 → daily-feed/replay/<runId>/reader.txt、reader.html 与 coverage/（runId 与 contentHash 可重复，不写正式状态）
⑦ terms   data/terms/ledger.jsonl → reports/weekly-editor/<date>.{md,json} → confirm/reject 写回词表
```

**边界**：页面与 compose 不调模型；导语暂用模板。被反爬的源保持 probe/blocked，不绕过。
初评、复评缺少模型或预算时保留 pending，未知扣费按 unknown 处理。深度稿缺核验记录或预算不足时只留全文，手机端允许为空。
