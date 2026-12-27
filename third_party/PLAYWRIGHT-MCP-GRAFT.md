# Playwright MCP 源码嫁接说明

- 上游：`https://github.com/microsoft/playwright-mcp`，commit `1c98b42f8df6`（2026-12-26）
- 嫁接目录：`third_party/playwright-mcp/`（保留 `package.json`、`cli.js`、`index.js`、`index.d.ts`、`config.d.ts`、`server.json`、`roll.js`、`NODE_VERSION`、`LICENSE`、`README.md`）
- 许可证：**Apache-2.0**（见 `third_party/playwright-mcp/LICENSE`），保留 NOTICE 与版权声明后可无限台数部署，无席位费
- 固定版本：`@playwright/mcp@0.0.88`（上游 `roll.js` 会从 `microsoft/playwright` monorepo 汇总实现；因此本仓库采用「官方锁定 npm 包 + 元数据源码留档」方式，避免搬运数百 MB 的 monorepo）
- 集成方式：设备端 Agent 通过 `npx --no-install @playwright/mcp@0.0.88`（离线缓存包）或全局安装的 `playwright-mcp` 启动 stdio MCP 子进程；中控台 `server/computer_use.py` 统一纳管

## 免费与规模约束

1. 全部本地运行：Chrome / Firefox / WebKit 由设备本机 Playwright 驱动，不经任何云端浏览器服务。
2. 版本锁死 `0.0.88`，禁止 `@latest`，防止上游变更导致 50 台同时失效。
3. 使用无障碍快照（accessibility tree）而非截图驱动，无需视觉模型，确定性更高且节省模型 API Key 费用。
