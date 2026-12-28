# DS-Bot 原生嫁接说明（V0.1.7）

- **上游仓库**：https://github.com/Fei-Craft/DS-Bot
- **源码版本**：0.4.15，commit `e818174f1d48b06150989ee21239c2ed5bf05e66`（2026-12-20）
- **最高约束**：源码优先、不重写。右侧栏运行的即为上游原生构建产物与原生 Host 服务，未重写、未简化、未替换任何模块。

## 结构
```
third_party/DS-Bot-feicraft/
  app/ui/dist/                 # 原生 Vite 构建产物（React 19 + 236 client 模块 + 88 UI 模块）
  app/src/host.mjs             # 原生 host.mjs：启动 148 个 host 模块的完整 API 与静态 Web 服务
  scripts/dsbot_host.mjs       # 本项目启动器（只 fork 原生 host，不修改源码）
server/dsbot_bridge.py         # 同源反向代理 /dsbot/* 与 /api/ui-plugins/*，自动维护访问 Cookie
server/main.py                 # lifespan 启停 + include_router
web/index.html / web/style.css # 右侧栏单一 iframe 入口，移除原三模式切换条
```

## 本地重建前端（如需）
```bash
cd third_party/DS-Bot-feicraft/app
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --no-audit --no-fund
npm run build    # 生成 app/ui/dist
```

## 运行时
- `server/main.py` 启动时随 FastAPI lifespan 启动 `scripts/dsbot_host.mjs`，Host 以 `DSH_HOME=data/dsbot-home` 持久化 BOT、群聊、会话与设置。
- `/dsbot/*` 同源代理到 Host 的 loopback Web 服务，自动完成首访 token → `dsh-auth-*` Cookie 签发，透传 SSE 事件流。
- `/api/ui-plugins/*` 映射原生前端使用的根路径插件接口。
- 右侧栏 `#dsbotFrame` 加载 `/dsbot/`，与原三模式（💬 DSH 对话 / 🤖 BOT 团队 / 👥 BOT 群聊）相比不再有独立输入框；DSH Agent 对话、`+新建 Bot`、`新建群聊` 均由原生侧栏与 `New…` 菜单承载。
