# DSH 底座集成（V0.02 真正对接）

## 一句话结论

中控台通过 **DSH 官方 Python SDK**（`deepseek-harness-sdk`）真正执行 `via=dsh` 任务：
`DeepSeekHarness.run(prompt, session_id)` 提交任务、等待 agent 完成、拿回 `final_response`，
结果自动回写中控台任务流并在网页实时显示。不再只是占位接口。

## 仓库与许可

- 官方仓库：`github.com/deepseek-ai/deepseek-harness`（MIT，DeepSeek AI 官方）
- 状态：**Developer Preview，会有破坏性变更** —— 升级 SDK 前先看官方 Release
- 编程接口：`pip install deepseek-harness-sdk`（自带匹配的原生运行时 wheel，**无需系统 Node.js**）
- 远端桌面：DSH 内置 Computer Use 操作**本机**；操作其他电脑需 CrossDesk MCP 桥接

## 三层关系

| 层 | 组件 | 角色 |
|---|---|---|
| 底座 | DSH SDK（sdk profile） | 智能体运行时：工具、权限、会话、插件 |
| 远端操作 | CrossDesk MCP 插件 | 让 agent 看屏、点击、打字、传文件（操作远端机） |
| 中控对接 | `server/dsh.py` | 后台线程调 SDK，把任务/结果映射回中控台任务流 |

## 数据流

```
网页下发 via=dsh 任务
   → 审批（或免审批直接放行）
   → main.dispatch_if_dsh() → DSHRunner 后台线程
   → DeepSeekHarness.run(prompt, session_id="zk-<任务id>")
   → on_done 回调（run_coroutine_threadsafe 回到事件循环）
   → hub.finish_task() → WebSocket 推送 → 网页任务流显示结果
```

> SDK 的 `run()` 是同步阻塞的，所以必须在后台线程调用；
> 否则一次任务会让所有设备的实时监控停摆。

## 部署步骤（在中控机上运行）

```bash
# 1. 一键安装 SDK + 初始化隔离目录 + 写入 .env 配置
bash scripts/setup_dsh.sh

# 2. 在 .env 里填你的 key（脚本故意不代填）
#    DEEPSEEK_API_KEY=sk-...
#    可选：DEEPSEEK_BASE_URL（OpenAI 兼容端点）、DSH_MODEL

# 3. 启动中控台
bash scripts/run.sh
```

打开网页 → 顶部「数据看板」→ 任务流选择「DSH 智能体」下发任务。
点右上角「🔑 口令」不用动，DSH 状态在侧边（见下方自检）。

### 自检是否真的就绪

```bash
curl "http://<中控机IP>:8000/api/dsh/status?password=<你的口令>"
```

`status` 字段含义：

| status | 含义 | 处理 |
|---|---|---|
| `ready` | SDK、key、开关都就绪，可执行任务 | — |
| `disabled` | 未启用 | `.env` 设 `DSH_ENABLED=true` |
| `sdk_missing` | 没装 SDK | 跑 `scripts/setup_dsh.sh` |
| `api_key_missing` | 没配 key | `.env` 填 `DEEPSEEK_API_KEY` |

## 操作远端电脑（CrossDesk MCP）

DSH 内置 Computer Use 默认操作**运行 DSH 的那台电脑**。要操作其他 4 台电脑，
需要装 CrossDesk MCP 插件，让 agent 通过它连到远端机：

```bash
# 先把 crossdesk-mcp-<平台>.tgz 放到 dsh/ 目录，再执行：
DSH_HOME=<data/dsh-home 的绝对路径> \
  <项目>/.venv/bin/dsh plugin --profile sdk add file:<项目>/dsh/crossdesk-mcp-<平台>.tgz
```

然后在任务里写明目标机（中控台会自动把设备名/系统/IP 写进 prompt）。
CrossDesk 的访问密码**只在本地面板输入**，不要写进聊天、命令行或代码库。

### DSH 自带 Computer Use（操作本机桌面）

1. 打开 DSH Web UI：`dsh web`（默认 `http://127.0.0.1:3080`）
2. 侧栏 → 插件 → 内置插件配置 → 开启「自动电脑操作」
3. Windows：保持桌面解锁即可；macOS：授予辅助功能 + 屏幕录制权限
4. 需要让 Claude Code / Cursor 操作时，用官方 `dsh_cua` MCP server
   （配置见官方文档 computer-use-mcp，`--profile cua-mcp`）

## 重要约束（必读）

- **隔离目录**：SDK 强制定向独立的 `DSH_HOME` 与 workspace；脚本已设为 `data/dsh-home` 和
  `data/dsh-workspace`，建议只放可丢弃的临时文件。`sdk-minimal` profile 的 shell 是
  `danger-full-access`，不要指向重要资料目录。
- **会话**：每个中控台任务用 `zk-<任务id>` 作 session_id，互不串扰；日志留在
  `$DSH_HOME/sessions` 下（未压缩 JSONL），注意清理。
- **并发**：后台线程可并发，但 DSH agent 很吃 token；建议同时只跑少量任务。
- **Windows 权限**：Smart App Control 可能拦截本地编译的辅助程序；桌面端自带已签名版本。
- **不推荐把 SDK 塞进中控台进程**：SDK 会拉起独立 `dsh` 子进程并管理其生命周期，
  中控台只做"提交 + 回收"，职责清晰，DSH 升级不影响中控台主程序。

## 其他 MCP 客户端配置参考

见 `crossdesk-mcp.example.json`（Codex / Claude Code 手动注册 CrossDesk MCP 用；
DSH 走 `dsh plugin` 安装，不用手写这段）。
