# Windows 桌面版 / 手机版（复用同一套网页，不重写 UI）

原则：**UI 只有一套 `web/`，桌面版和手机版都是现成壳套上去**，改界面只改 `web/`，三端同步生效。

## 三端关系

| 端 | 方案 | 是否重写 UI |
|---|---|---|
| 网页版 | 直接访问 `http://中控机IP:8000` | 无（原版） |
| 手机版 | PWA：手机浏览器打开上述地址 → 菜单「添加到主屏幕」，即成 App 图标 | 无（复用 web） |
| Windows 桌面版 | Electron 壳：本目录 `npm install && npm start`，指向中控机地址 | 无（复用 web） |

## Windows 桌面版

```bash
cd desktop
npm install
echo "http://192.168.1.11:8000" > server-url.txt   # 改成你的中控机地址
npm start                                          # 开发运行
# 打包 exe：
npx electron-builder --win --x64
```

生成安装包在 `desktop/dist/`。也可以设环境变量 `ZKT_URL` 代替 `server-url.txt`。

> 桌面版本质是一个指向中控台的窗口；中控台服务要先起来。这样能保证三端功能永远一致，
> 也符合"借用现有组件、别重写"的原则。

## 手机版（PWA）

1. 手机连同一 Wi-Fi / Tailscale
2. 用 Chrome / Edge 打开 `http://中控机IP:8000` 并输口令
3. 浏览器菜单 →「添加到主屏幕」→ 出现"中控台"图标，点开就是全屏 App
4. 已加 `manifest.webmanifest`、`sw.js`（缓存外壳，弱网也能打开界面）

> 语音入口依赖浏览器 Web Speech API，手机端请用 Chrome（iOS Safari 不支持语音识别，
> 但可正常用文字操控）。

## 为什么不用原生 App / 重新写界面

- 原生双端维护成本翻倍，且和网页功能容易不一致
- Electron + PWA 是现成开源方案，套壳即可，UI 永远一份
- 真需要离线本地运行时，再把中控台进程一起打包（后续版本）
