/* Electron 壳：只负责开一个窗口指向中控台网页，UI 全部复用 web/，零重写。
   用现成 Electron，唯一配置是中控机地址（可从环境变量或配置文件读）。*/
const { app, BrowserWindow, Menu } = require('electron');
const path = require('path');
const fs = require('fs');

// 地址来源：环境变量 > 同目录 server-url.txt > 默认本机
const urlFile = path.join(__dirname, 'server-url.txt');
let target = process.env.ZKT_URL || 'http://127.0.0.1:8000';
if (fs.existsSync(urlFile)) {
  const v = fs.readFileSync(urlFile, 'utf8').trim();
  if (v) target = v;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 900, minHeight: 600,
    title: '章鱼中控台',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    webPreferences: { nodeIntegration: false, contextIsolation: true },
  });
  win.loadURL(target);
  // 服务未启动时显示引导页（避免白屏），每 3 秒自动重试
  win.webContents.on('did-fail-load', (e, code, desc, url, isMain) => {
    if (!isMain) return;
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
body{background:#0b1020;color:#e8edf7;font-family:"Microsoft YaHei",sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.box{max-width:520px;text-align:center;padding:32px}
h1{font-size:22px;margin:0 0 12px}
p{color:#93a0b8;font-size:14px;line-height:2}
button{margin-top:20px;padding:12px 32px;border:0;border-radius:10px;background:linear-gradient(90deg,#4fd1c5,#b69bff);color:#08121f;font-size:15px;font-weight:700}
</style></head><body><div class="box">
<h1>⏳ 中控台服务未启动</h1>
<p>正在自动重试连接 ${target} …<br>
首次使用：请双击桌面「中控台服务」图标启动后端<br>
或运行安装目录内 resources\\console-service.bat<br>
服务启动成功后此页面会自动进入控制台</p>
<button onclick="location.href='${target}'">立即重试</button>
</div></body></html>`));
    setTimeout(() => win.loadURL(target).catch(() => {}), 3000);
  });
  // 外部链接用系统浏览器打开，不在壳里跳走
  win.webContents.setWindowOpenHandler(({ url }) => {
    require('electron').shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
