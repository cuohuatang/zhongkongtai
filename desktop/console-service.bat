@echo off
chcp 65001 >nul
title 智能体中控台服务
rem 中控台后端服务（安装器已内嵌 Python 与依赖）
cd /d "%~dp0backend"
set "PY=%~dp0backend\.venv\Scripts\python.exe"
if not exist "%PY%" set "PY=%~dp0Python\python.exe"
if not exist "%PY%" set "PY=python"
if not exist .env copy .env.example .env >nul
if not exist config\devices.yaml copy config\devices.example.yaml config\devices.yaml >nul
echo ==========================================
echo   智能体中控台服务启动中...
echo   浏览器将自动打开 http://127.0.0.1:8000
echo   默认口令: zhongkongtai
echo   关闭本窗口 = 停止服务
echo ==========================================
start "" http://127.0.0.1:8000
"%PY%" -m server.main
pause
