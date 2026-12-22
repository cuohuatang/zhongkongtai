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
    title: '智能体中控台',
    webPreferences: { nodeIntegration: false, contextIsolation: true },
  });
  win.loadURL(target);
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
