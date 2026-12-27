# dsh-bots 嫁接说明

- 来源：https://github.com/kadaliao/dsh-bots @ `e3d6661841fb`（2026-12-27）
- 许可证：MIT（原样保留 `LICENSE`）
- 角色：**BOT 调度员**——用户只与主BOT（调度员）对话，调度员拆解需求、分派对口 BOT、跟进、汇报；看门狗巡检（重试/催办/卡住标记）。
- 本仓保留：`index.js` / `client.js`（原生聊天面板逻辑，作为右栏 BOT 工作界面的原生嫁接基准）、`lib/`（调度与记忆核心）、`locale/`、`relay/`、`API.md`、`docs/guide.md`。
- 未保留：`test/`、`mobile/`、`site/`、`logos/`、其余 docs（体积原因，源可回溯上游）。
- 禁用项：不接入任何云端托管依赖；版本锁见 `config/bot_versions.json`。

## 中控台适配约定

1. 调度员的「分派」映射为中控台任务：目标 BOT 若绑定设备，任务经 `/api/task/pending/{device}` 由该设备 Agent 执行（`via=agent`），或走电脑操作引擎（`via=computer_use`）。
2. BOT 模型直接复用设置中心「模型供应商与模型管理」；备用模型同规则。
3. 看门狗定时器在 `server/bot_hub.py` 内实现，巡检间隔可配置，默认 5 分钟。
