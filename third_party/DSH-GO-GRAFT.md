# DSH-Go 源码嫁接说明

本目录 `dsh-Go/` 为 [ccch1mneyyy/dsh-Go](https://github.com/ccch1mneyyy/dsh-Go) 的前后端源码嫁接（HEAD `9a2c6fe1f1323c2e1cf013cd44e453a0ef8190f2`），采用上游 **AGPL-3.0** 许可证，完整许可证与第三方声明保留在 `dsh-Go/LICENSE`、`dsh-Go/THIRD_PARTY_NOTICES.md`。

## 嫁接范围

| 模块 | 来源 | 用途 |
|---|---|---|
| `app/lib/` | DSH-Go Flutter 前端 | 手机原生聊天壳、主题/配色系统、会话/蜂巢/插件/远程主机 |
| `app/android/` | DSH-Go Kotlin 宿主 | 本机 DSH 引擎、手机操控、Android 构建配置 |
| `packages/dsh_client` 等 | DSH-Go 协议层 | RPC/Mux/Transcript、SSH/Relay 网关协议 |
| `runtime/`、`services/`、`tooling/` | DSH-Go 后端与构建链 | 本机引擎、桥接 `/dsh-go/v1/*`、网关中继 |
| `docs/architecture.md` 等 | 架构地图 | 前后端设计依据 |

已排除上游 350MB 测试素材（`app/test/`）与 `.git` 历史，其余为可编译完整源码。

## 中控台嫁接点（本项目新增）

1. **`app/lib/ui/console/console_screen.dart`**：新增「智能体中控台」页面，沿用 DSH-Go 的 `DshColors`/`Theme` 设计体系，通过 REST 对接中控台后端：
   - `GET /api/state`（设备与任务状态）
   - `POST /api/chat` + `GET /api/chat/history`（Agent 对话下发指令 / DSH 执行结果）
   - `POST /api/plugins/deploy`（一键分发 Freefall 驾驶员）
   - `POST /api/device/{id}/power/{on|off}`、`POST /api/task/{id}/approve`
   - 服务器地址与密码保存在 `SharedPreferences`，与桌面版/网页版共用同一套后端与密码。
2. **`app/lib/state/drawer_destination.dart`**：新增 `console` 导航目标。
3. **`app/lib/ui/shell/sessions_drawer.dart`**：抽屉底栏新增「智能体中控台」圆形入口。
4. **`app/lib/ui/shell/home_shell.dart` / `quick_panel.dart`**：注册页面跳转与快捷入口显示。
5. **`app/android/app/build.gradle.kts`**：应用显示名改为「智能体中控台」。

## 合规与品牌

- 按上游 `ASSETS.md` 要求，修改版未使用 DSH Go 商标与角色形象，应用显示名已更换。
- 若对外分发衍生版本，请按上游 README「授权与致谢」条款，通过 Issues 联系原作者 `ccch1mneyyy` 并标注本仓库来源。
- 手机版可运行于「远程主机 / 中控台」模式：本机引擎 rootfs 未打入本 APK，DSH 执行由中控机后端承担，因此 APK 体积可保持轻量；如需本机离线引擎，可在 `dsh-Go/` 内运行 `bash runtime/build-runtime.sh arm64-v8a` 后按上游构建链重打包。
