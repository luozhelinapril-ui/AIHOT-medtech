# AIHOT-MedTech

每天北京时间 08:30，自动产出一份面向器械行业从业者的中文**外科医疗器械日报**。

- 架构：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 决策记录：[docs/DECISIONS.md](docs/DECISIONS.md)
- 待办与扩展：[docs/TODO.md](docs/TODO.md)
- 当前阶段：[docs/CURRENT_PHASE.md](docs/CURRENT_PHASE.md)
- 给编码 agent 的约定：[AGENTS.md](AGENTS.md)

当前阶段：P0（骨架与配置）。

## 先跑一下

```bash
node -v                          # 需要 24 以上
node scripts/check-network.ts    # 检查这台机器能不能访问 GitHub、模型服务和每个信源
```

本项目参考了 [AIHOT](https://github.com/KKKKhazix/AIHOT)（MIT 许可）的判断方法，搬用的代码片段会保留原出处与许可声明。
