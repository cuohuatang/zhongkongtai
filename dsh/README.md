# DSH 底座集成（需求③）

## 结论：可以用 DSH 当底座，而且它是官方验证过的组合

**DSH（DeepSeek Harness）** 是开源的智能体框架（Agent Harness），
仓库：`github.com/deepseek-ai/deepseek-harness`。核心思想是"一切皆插件、运行可重建"，
相当于一个**智能体操作系统内核**：模型、工具、策略、存储、界面都是可组合插件。

**关键**：CrossDesk 官方原生支持 DSH —— 装一个 MCP 插件包，就能在 DSH 对话里
让 Agent 查看并操作远端电脑，画面在对话右侧栏实时监看。这正是你要的"驾驶员 + 中控"。

## 三层关系

| 层 | 组件 | 角色 |
|---|---|---|
| 底座（内核） | DSH / DeepSeek Harness | 智能体运行时：管工具、权限、记忆、会话、插件 |
| 桌面宿主 | DSH Desktop（社区开源，MIT） | 把 DSH 装成 Windows/macOS 桌面应用，托盘常驻、免配 Node |
| 远端操作 | CrossDesk MCP 插件 | 让 DSH 里的 Agent 看屏、点击、打字、传文件 |

## 在本项目中的位置

```
手机/网页 → 中控台(FastAPI) → 任务 via=dsh → DSH 底座 → CrossDesk MCP → 目标机 CrossDesk 被控端
```

- 任务 `via=agent`：走项目自带的轻量 Agent（执行命令行脚本）。
- 任务 `via=dsh`：交给 DSH 底座，由智能体通过 CrossDesk MCP 操作远端桌面。

## 安装步骤（在 1 号中控机上）

1. 安装 DSH Desktop（社区版，MIT）
   - 下载：搜索 `dsh-desktop` 的 GitHub Release，选 Windows x64 或 macOS Universal
   - 安装包自带 Electron/Node/pnpm 和固定版本 DSH，无需自己装 Node

2. 安装 CrossDesk MCP 插件包
   - 在 CrossDesk 的 GitHub 构建产物页下载 `crossdesk-mcp-<平台>.tgz`
     （如 `chunkdash-crossdesk-mcp-0.2.0.tgz`）
   - 在 DSH 终端执行：
     ```
     dsh plugin --profile desktop add /绝对路径/chunkdash-crossdesk-mcp-0.2.0.tgz
     ```
   - 重启 DSH，确认 `@chunkdash/crossdesk-mcp` 已启用

3. 配置远端电脑
   - 每台工作机安装并运行 CrossDesk 客户端，保持在线
   - 记录 9 位设备 ID 和访问密码（**密码不要进聊天/代码，只在 DSH 面板里输**）
   - 授予屏幕录制 / 辅助功能权限

4. 使用中控台
   - 在任务栏选择 `DSH 智能体`，下发任务
   - Agent 会在 DSH 对话右侧打开 CrossDesk 监看面板
   - 你在面板里选设备、输密码、选"仅查看"或"允许控制"
   - 可实时监看、暂停 Agent、人工接管、断开

## 重要约束（V0.01 必读）

- **可信设备限制**：若被控端开启了"仅允许可信设备控制"，当前 MCP 不支持配对能力，
  需改用桌面/移动客户端。想让 AI 接管就别开这个限制。
- **版本耦合**：CrossDesk 的 MCP / CLI / 桌面端版本要同步升级，先升服务端再升客户端。
- **开发版标记**：MCP 侧栏目前在 macOS 的 Codex 和 DSH `0.2.2-rc.1` 上验证过，
  Harness 网页版不支持侧栏。其他平台以实测为准。
- **凭据安全**：CrossDesk 密码与系统解锁密码永远只在本地面板输入，
  不要让 Agent 在聊天或工具参数里传递。

## MCP 客户端配置参考（Codex / Claude Code）

见 `crossdesk-mcp.example.json`。DSH 走插件包安装，不用手写这段。
