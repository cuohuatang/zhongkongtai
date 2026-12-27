# Cua Driver 源码嫁接说明

- 上游：`https://github.com/trycua/cua`，commit `6b88de16e2a8`（2026-12-27）
- 嫁接目录：`third_party/cua-driver/`（取 `libs/cua-driver/` 核心源码：`rust/`、`python/`、`typescript/`、`contract/`、`docs/`、`scripts/`、`tools/`、`README.md`）
- 许可证：**MIT**（见 `third_party/cua-driver/LICENSE.md`），允许 50 台及更多设备本地部署，无席位费、无按台授权费
- 集成方式：设备端 Agent 通过 `cua-driver mcp`（stdio MCP）或 `cua-driver call` 调用本机原生运行时；中控台 `server/computer_use.py` 统一纳管

## 免费与合规硬约束（50 台基线）

1. **只用本地开源 Driver**：`cua-driver mcp` / `cua-driver call` 完全本地运行，无需账号、无需云。
2. **禁止安装 `cua-perception` 扩展**：该扩展不是 MIT，内含 OmniParser 图标检测器，为 **AGPL-3.0-only**；安装后再分发或通过网络向用户提供会触发 AGPL 源码义务。本嫁接**不包含**该扩展。
3. **禁用付费云生态**：不使用 Cua Cloud（付费托管 macOS 环境）、`cua auth login`、`cua host setup`（cua.ai 云中继）、Cua Spaces 订阅。
4. **权限模式固定 `bounded`**：以审查过的清单约束可用工具与资源，不使用 `unrestricted`，全量留痕。
5. **支持 `--text-only`**：纯文本模型环境只走无障碍树，不向模型传截图，降低唯一持续支出（模型 API Key）的 token 消耗。

## 未复制的上游目录

`compat-fixtures/`、`tests/`、`examples/`、`hyprland-plugin/`、`wayland-helper/`、`kwin-target-helper/` 为测试夹具/桌面环境插件，中控台不依赖，故不纳入仓库以保持轻量。
