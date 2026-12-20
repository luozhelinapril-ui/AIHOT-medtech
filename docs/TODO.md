Reality version: W4a | Last verified: 2026-10-27 by Claude

# 待办与未来扩展

## 运行一周后再决定
- [ ] 门槛是否允许在一个范围内自动调整（D-009）
- [ ] PubMed / ClinicalTrials.gov 的查询范围和每日上限是否合适（D-007）
- [ ] DeepSeek 与 Kimi 的选择（D-005）
- [ ] 媒体覆盖偏薄：是否扩源（D-006）。候选：FDA 官方数据（510(k)/PMA/De Novo/召回）、MedTech Dive、Fierce Medtech、Medgadget；MassDevice 换代理节点再试

## 波次计划（详见 CURRENT_PHASE.md）
- [x] W2 可靠性：`npm run doctor`、内部版告警、数据完整性检查
- [x] W3 用好反馈：“漏了”自动诊断、反馈汇总进内部版、参考示例生效核对（反馈记录由发布侧的微信入口完成，D-018）
- [x] W4a 评测样本（Tech Radar 历史审核 + 反馈）、评测脚本（门槛扫描、查全与误入）
- [ ] W4b 每周《编辑建议》
- [ ] W5 Med Device Online 列表页规则；PubMed 查询调优；效率指标；DeepSeek 与 Kimi 对比

## 信源扩展（D-006：先不加，逐步来）
- [ ] 公司源（Medtronic、ClearPoint 等已登记、但未启用的）
- [ ] FDA（openFDA 510(k) / PMA / De Novo / 召回）与 NMPA 官方审批
- [ ] 其他专科（骨科、心血管、普外等）的媒体和公司
- [ ] MassDevice 的合规替代渠道（例如官方邮件简报）

## 未来可扩展
- [x] 自动发布到微信公众号：草稿箱 + 手动群发 + 微信反馈（D-015、D-016，docs/PUBLISHING.md）
- [ ] 云端看门狗：每天 08:45 检查 GitHub 上有没有当天的提交，没有就提醒 ZL（不依赖 Mac Mini）
- [ ] 家庭 IP 频繁变化时：固定 IP 的国内云服务器做公众号发布中转
- [ ] 公众号认证后：全自动群发；读者数据（阅读、点赞、留言）进 data/feedback/audience.jsonl
- [ ] 周报 / 月报（从日报汇编）
- [ ] 网页版归档与搜索（GitHub Pages 静态页，或把数据推进一个 AIHOT 实例）
- [ ] 更强的事件归并（用模型逐对比较，把同一事件的多源报道折叠成一条）
