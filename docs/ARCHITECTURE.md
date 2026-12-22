# 架构说明（V0.01）

## 分层

| 层 | 实现 | 说明 |
|---|---|---|
| 交互层 | `web/`（原生 HTML/JS，WebSocket） | 设备墙、电源按钮、任务流、审批；手机浏览器可用 |
| 调度层 | `server/`（FastAPI） | 状态中心 Hub、实时广播、任务编排、鉴权 |
| 执行层 | `agent/agent.py` + DSH | 双通道：轻量命令行 Agent / DSH 智能体 + CrossDesk MCP |
| 硬件层 | `server/power.py` | 微联云开机卡 API + WOL 魔术包兜底 |

## 关键设计

### 无限扩展
`Hub.devices` 是以 `id` 为键的字典，来自 `devices.yaml`。V0.01 支持：
- 启动时读取全部设备（数量无上限）
- 运行时通过 `POST /api/device/add` / `DELETE /api/device/{id}` 动态增删
- UI 通过 WebSocket 的 `device_added` / `device_removed` 事件实时更新

> 后续若设备规模到数百台，可把 Hub 的状态换到 Redis，接口不变。

### 实时状态
- 中控台维护每台 `DeviceRuntime`（电源态、Agent 态、心跳时间、CPU/内存、当前任务）
- Agent 每 8 秒心跳一次，携带资源占用
- 状态变化通过 `broadcast_sync` 推给所有 WebSocket 订阅者
- 定时扫描（10 秒）把超过 45 秒没心跳的设备标记为离线

### 电源状态机
```
unknown ─开机→ booting ─心跳→ on ─关机→ shutting_down → off
            │                          │
            └失败→ error         开机卡失败→ WOL兜底
```
心跳是"实际已上线"的权威信号；开机卡 API 返回成功只是"指令已下发"。

### 任务流
```
下发(pending) ─审批→ approved ─Agent领取→ running ─回传→ done/failed
                  └不审批→ rejected
```
`via=agent`：Agent 轮询 `/api/task/pending/{id}` 取命令执行。
`via=dsh`：任务由 DSH 底座通过 CrossDesk MCP 操作远端桌面（见 dsh/README.md）。

## 安全边界

- `.gitignore` 忽略 `.env`、`config/devices.yaml`，token 不进代码库
- 控制面板用 `CONSOLE_PASSWORD` 保护（V0.01 轻量方案）
- Agent 心跳接口不设口令，靠 `device_id` 识别；部署时应在 Tailscale 内网内
- 敏感任务默认 `require_approval=true`
- CrossDesk 密码 / 系统解锁密码只在本地面板输入，不进聊天或工具参数

## 后续版本方向（不在 V0.01）

- V0.1：状态持久化（SQLite/Redis）、多用户与 RBAC、任务定时调度
- V0.2：DSH 任务的自动回传桥接（把 MCP 执行结果写回任务状态）
- V0.3：手机原生 App / PWA 离线、语音下发入口
