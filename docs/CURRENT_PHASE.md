Reality version: P0 | Last verified: 2026-10-25 by Claude

# 当前阶段：P0 → P1

## P0 骨架与配置（进行中）
- [x] 架构、决策、待办文档
- [x] 目录骨架、`package.json`、`tsconfig.json`、`.env.example`、`AGENTS.md`
- [x] 配置：9 个信源（`config/sources.json`）、门槛与日报规格、固定分类、关注词表（Tech Radar 种子，默认未启用）、模型
- [x] 核心数据结构（`src/lib/types.ts`）
- [x] 网络连通检查脚本（`scripts/check-network.ts`）
- [x] ZL 在 Mac Mini 上跑网络检查（2026-10-25）：海外信源须经本机代理 127.0.0.1:7890；经代理 22 项中 17 项通过。BioWorld、MassDevice 返回 403（标为 probe）
- [ ] 本地文件夹初始化为 git 仓库，并关联 GitHub（取决于 GitHub 能不能连上）

## P1 采集 + 归档（下一步）
- 采集器：rss、pubmed、ctgov、web_list
- 统一格式、去重、原始归档、信源健康记录
- CT.gov 企业器械试验识别（规则层）
- 采集请求失败自动重试（网络检查中有偶发超时）；代理不可用时整轮明确报错
- 验收：连续 3 天有完整的原始归档，失败的信源会明确报出

## 本阶段边界
- 不调用模型（P2 才接 DeepSeek）
- 不新增信源（D-006）
