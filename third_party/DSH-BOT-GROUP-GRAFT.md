# dsh-bot-group 嫁接说明

- 来源：https://github.com/MJ-CJM/DSH-Bot @ `b505fe468555`（2026-12-27）
- 许可证：MIT（原样保留 `LICENSE`）
- 角色：**BOT 群聊协作**——总管（主BOT）在群里安排分工、返工、复测、裁决；最多 16 人群；「本条发给」临时选人；方案红蓝对抗评审。
- 本仓保留：`packages/dsh-bot/src`（群协作核心）、`packages/dsh-bot/coordinator`（总管/Leader 编排）、`packages/dsh-bot/locale`、`adapters/`（执行引擎适配，作为设备 Agent 绑定的原生参照）。
- 未保留：`tests/`、`evals/`、`spikes/`、`docs/`、`assets/`、`build/`（体积原因，源可回溯上游）。
- 禁用项：不接入任何云端托管依赖；版本锁见 `config/bot_versions.json`。

## 中控台适配约定

1. 群聊「本条发给」→ `POST /api/bots/groups/{id}/say`，`to` 指定成员或 Leader。
2. Leader 的分工动作产生 BOT 任务，与调度员任务同一张任务表，同样支持设备 Agent 绑定。
3. 群消息、发言顺序、进度按原生「按群内顺序发言，每人能看到前一位实际回复」的规则实现。
