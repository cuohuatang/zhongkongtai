@echo off
chcp 65001 >nul
title 智能体中控台 - 后端服务
cd /d %~dp0

echo ============================================
echo   智能体中控台 后端一键启动
echo ============================================
echo.

rem ---- 检测 Python，没有就用 winget 装 ----
where python >nul 2>nul
if errorlevel 1 (
  echo [1/4] 未检测到 Python，正在自动安装（约 1-2 分钟）...
  winget install -e --id Python.Python.3.12 --accept-source-agreements --accept-package-agreements
  refreshenv
)
where python >nul 2>nul
if errorlevel 1 (
  echo.
  echo [错误] Python 安装失败或需要重启终端后重试本脚本。
  echo 也可以手动安装：https://www.python.org/downloads/  勾选 Add to PATH
  pause & exit /b 1
)
echo [1/4] Python 就绪：& python --version

rem ---- 虚拟环境与依赖 ----
echo [2/4] 准备运行环境（首次运行会下载依赖，约 1-2 分钟）...
if not exist .venv python -m venv .venv
call .venv\Scripts\activate.bat
python -m pip install -q --upgrade pip
python -m pip install -q -r requirements.txt

rem ---- 初始化配置 ----
echo [3/4] 初始化配置文件...
if not exist .env copy .env.example .env >nul
if not exist config\devices.yaml copy config\devices.example.yaml config\devices.yaml >nul
echo     - 默认访问口令: zhongkongtai（进设置页可改）
echo     - 设备清单在 config\devices.yaml（按注释填每台电脑的 IP/MAC/开机卡token）

rem ---- 启动 ----
echo [4/4] 启动服务...
echo.
echo   启动后浏览器会自动打开 http://127.0.0.1:8000
echo   本机 Win 客户端(EXE)无需改配置即可直接用
echo   手机/其他电脑访问: http://本机IP:8000（同一路由器下）
echo   关闭本窗口 = 停止中控台
echo.
start "" http://127.0.0.1:8000
python -m server.main
pause
