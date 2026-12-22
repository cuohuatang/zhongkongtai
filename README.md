# 智能体中控台（zhongkongtai）

> 把多台闲置电脑组成一支听你指挥的 AI 员工队 —— 一人公司的中控台。
> 版本：**V0.04**

## 特性

- ✅ **无限扩展**：设备在 `config/devices.yaml` 里声明，追加条目即可，数量无上限；支持运行时热添加/移除。
- ✅ **实时状态**：WebSocket 推送，UI 实时显示每台电脑的电源状态、在线/离线、CPU/内存、当前任务。
- ✅ **A+C 双视图 UI**：默认 **C 桌面预览墙**（每台电脑实时画面缩略图 + 群控批量开关机），顶部一键切到 **A 深色驾驶舱数据看板**（统计卡片 + CPU/内存进度条 + 任务流）。画面通过每台设备的 `snapshot_url` 接入 CrossDesk DeskHub 截图，未配置则优雅降级为占位图。
- ✅ **远程开关机**：封装微联云开机卡 HTTP API，开机失败自动用 WOL（魔术包）兜底。
- ✅ **双执行通道**：轻量任务走设备端 Agent 执行命令行；复杂桌面操作走 **DSH 智能体底座 + CrossDesk MCP**。V0.02 起 `via=dsh` 通过官方 Python SDK 真正执行并回写结果，未装 SDK 时优雅降级。
- ✅ **敏感任务审批**：任务可标记"需审批"，人工确认后才下发。
- ✅ **三端一套 UI**：网页版、手机版（PWA，添加到主屏幕即 App）、Windows 桌面版（Electron 壳）复用同一套 `web/`，改一次三端同步生效，不重复写 UI。
- ✅ **手机可用**：响应式 Web 界面，手机浏览器/Tailscale 内网访问即可遥控；设置页一键生成二维码，手机扫码直达控制台。
- ✅ **设置界面**：所有配置集中在一个简洁抽屉里 —— 扫码连接、开机卡 token、CrossDesk 连接信息、DSH 开关与 Key、语音入口、MCP/Skills 管理、访问口令。token/key 只写 `.env` 且脱敏回显，留空即不修改。
- ✅ **语音入口**：任务栏点 🎤 说话自动填任务（浏览器原生 Web Speech API，中文可用、零服务端、零 Key）；也提供本地离线 FunASR 选项。
- ✅ **MCP/Skills 集中管理**：设置页列出插件清单，点「装到所有设备」即通过 Agent 任务通道批量下发安装命令，复用现有任务流与审批机制。

## 架构

```
手机/网页 ──WebSocket──> 中控台 FastAPI ──开机卡API/WOL──> 各电脑电源
                              │
                              ├──心跳/任务──> 设备端 Agent（命令行任务）
                              └──via=dsh──> DSH 底座 ──MCP──> CrossDesk ──> 目标机桌面
```

详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 快速开始

### 1. 安装依赖

```bash
pip install -r requirements.txt
```

### 2. 配置

```bash
cp .env.example .env              # 填开机卡 token、访问口令
cp config/devices.example.yaml config/devices.yaml   # 填设备清单
```

编辑 `.env`：把每台开机卡的 token 填进对应变量；设置一个强 `CONSOLE_PASSWORD`。
编辑 `config/devices.yaml`：按格式列出你的电脑；**要加更多电脑就继续往下追加条目**。
如需在桌面墙看到某台电脑的实时画面，给该条目填 `snapshot_url`（CrossDesk DeskHub 截图地址或自建截图服务）；留空则显示"暂无画面"占位，不影响其他功能。

> ⚠️ token 只放在 `.env`，不要写进 devices.yaml，也不要提交（已被 .gitignore 忽略）。

### 3. 启动中控台（在 1 号中控机上）

```bash
python -m server.main
# 打开 http://<中控机IP>:8000
```

### 4. 在每台工作机上启动 Agent

```bash
pip install -r agent/requirements.txt
python agent/agent.py --server http://<中控机IP>:8000 --id pc2
```

### 5. （可选）启用 DSH 智能体通道

```bash
bash scripts/setup_dsh.sh          # 安装官方 SDK + 初始化隔离目录 + 写 .env
# 在 .env 填 DEEPSEEK_API_KEY，然后重启中控台
curl "http://<中控机IP>:8000/api/dsh/status?password=<口令>"   # status=ready 即就绪
```

之后任务选 `DSH 智能体` 就会真正交给 DSH 执行，结果实时回写到任务流。
操作远端电脑桌面需再装 CrossDesk MCP 插件，详见 [dsh/README.md](dsh/README.md)。

## 三端使用（同一套 UI）

| 端 | 怎么用 | 说明 |
|---|---|---|
| 🌐 网页版 | 浏览器打开 `http://<中控机IP>:8000` | 功能最全，PC 推荐 |
| 📱 手机版 | 浏览器打开上面地址 → 菜单「添加到主屏幕」 | 作为 PWA 全屏 App 运行，复用 web，带离线外壳 |
| 🖥 Windows 桌面版 | 安装 Electron 壳指向中控机地址 | 见 [desktop/README.md](desktop/README.md)，用 `ZKT_URL` 或 `server-url.txt` 指定地址 |

三端只改 `web/` 一处，刷新即同步；手机与中控机需在同一 Wi-Fi 或 Tailscale 内网。

## API 一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/state` | 全部设备与任务快照 |
| WS | `/ws` | 实时状态推送 |
| POST | `/api/device/{id}/power/{on\|off\|reboot\|status}` | 电源控制 |
| POST | `/api/device/add` | 动态添加设备 |
| DELETE | `/api/device/{id}` | 移除设备 |
| POST | `/api/agent/heartbeat` | Agent 心跳上报 |
| POST | `/api/task` | 下发任务 |
| POST | `/api/task/{id}/approve` | 审批任务 |
| GET | `/api/task/pending/{id}` | Agent 取待执行任务 |
| POST | `/api/task/{id}/result` | Agent 回传结果 |
| GET | `/api/dsh/status` | DSH 底座状态 |
| GET | `/api/config` | 读取配置（脱敏，不含明文 token/key） |
| POST | `/api/config` | 保存配置（留空字段不改，立即生效） |
| GET | `/api/qr?text=...&password=...` | 把文本生成 SVG 二维码（手机扫码） |
| GET | `/api/plugins` | 列出可安装的 MCP / Skills 插件 |
| POST | `/api/plugins/deploy` | 一键下发插件安装命令到所有设备（复用任务通道） |
| GET | `/manifest.webmanifest` | PWA 清单（手机添加到主屏幕） |
| GET | `/sw.js` | Service Worker（缓存 UI 外壳，API/WSS 不缓存） |

### 6. 设置界面（推荐，最简入口）

打开网页右上角「⚙ 设置」，或直接访问 `http://<中控机IP>:8000/#settings`：

| 区块 | 你要做什么 | 说明 |
|---|---|---|
| 📱 扫码连接 | 手机扫二维码 | 手机连同一 Wi-Fi / Tailscale 后扫码直达控制台，不用记 IP |
| 🔌 开机卡 token | 每台机粘贴 token | 留空=不改；只存 `.env`，不回显 |
| 🖥️ CrossDesk | 复制 ID | 官方用 9 位 ID + 6 位密码，**不支持扫码配对**，复制后在手机端填 |
| 🤖 DSH | 打开开关 + 填 Key | 让 `via=dsh` 任务真正执行 |
| 🎤 语音入口 | 任务栏点 🎤 说话 | 浏览器原生识别，自动填入任务标题；Chrome/Edge 中文可用 |
| 🧩 MCP/Skills 管理 | 点「装到所有设备」 | 一键把插件安装命令下发到所有设备的 Agent 执行 |
| 🔑 访问口令 | 填新口令 | 留空=不改，保存后立即生效 |

保存后配置立即生效，不必重启。字段刻意做少，能留空就留空。

## 安全说明

- 访问口令保护控制面板；开机卡 token 存 `.env`，不进代码库。
- 敏感任务默认需人工审批。
- 建议全程在 Tailscale 虚拟内网内访问，不把 8000 端口暴露到公网。

## 开源组件

| 用途 | 项目 | 许可 |
|---|---|---|
| 智能体底座 | DeepSeek Harness (DSH) | 开源 |
| 远端桌面/MCP | CrossDesk | GPL-3.0-only |
| 远控兜底 | RustDesk | AGPL-3.0 |
| 组网 | Tailscale | BSD-3 |
| 开机 | 微联云开机卡 HTTP API | — |
| Web 框架 | FastAPI | MIT |
| 语音入口 | Web Speech API（浏览器原生） | 浏览器内置 |
| 本地语音（可选） | FunASR | Apache-2.0 |
| Windows 桌面壳 | Electron | MIT |

## 版本

- **V0.04**（2026-12-22）：三端一套 UI —— 手机 PWA、Windows Electron 壳、网页版共用 `web/`；接入浏览器语音入口 🎤；新增 MCP/Skills 集中管理与「装到所有设备」一键下发；修复扫二维码时口令参数拼接错误导致的 401。
- **V0.03**（2026-12-22）：设置界面集中所有配置（扫码连接 + token + CrossDesk 信息 + DSH + 口令），脱敏回显、留空不改、保存即生效；新增 `/api/config` 读写与 `/api/qr` 二维码接口。
- **V0.02**（2026-12-22）：DSH 底座真正对接 —— 通过官方 Python SDK 执行 `via=dsh` 任务并回写结果；`/api/dsh/status` 改为真实探测；一键部署脚本 `scripts/setup_dsh.sh`；修复免审批任务卡在 pending 的问题。未装 SDK/未配 key 时优雅降级，不影响开关机与实时监控。
- **V0.01**（2026-12-22）：首个可运行版本 —— 无限扩展、WebSocket 实时监控、远程开关机与 WOL 兜底、任务流与审批、DSH 底座集成骨架，以及 **A+C 组合 UI**（桌面预览墙 + 深色数据看板，含群控与画面预览）。
