; 中控台 Win 安装器自定义逻辑：安装时自动准备 Python 环境与依赖
!macro customInstall
  DetailPrint "正在准备中控台运行环境…"

  ; ---- 定位可用 Python ----
  StrCpy $R9 ""
  ${If} ${FileExists} "$INSTDIR\Python\python.exe"
    StrCpy $R9 "$INSTDIR\Python\python.exe"
    DetailPrint "检测到内置 Python"
  ${Else}
    nsExec::ExecToStack 'cmd /c where python'
    Pop $0
    ${If} $0 == 0
      Pop $R9
      DetailPrint "检测到系统 Python: $R9"
    ${EndIf}
  ${EndIf}

  ; ---- 没有 Python 就自动下载安装（用系统 PowerShell 下载） ----
  ${If} $R9 == ""
    DetailPrint "未检测到 Python，开始自动下载（约 25MB）…"
    nsExec::ExecToLog `powershell -NoProfile -Command "[Net.ServicePointManager]::SecurityProtocol='Tls12'; Invoke-WebRequest 'https://www.python.org/ftp/python/3.12.8/python-3.12.8-amd64.exe' -OutFile '$PLUGINSDIR\py-setup.exe'"`
    Pop $0
    ${If} ${FileExists} "$PLUGINSDIR\py-setup.exe"
      DetailPrint "正在静默安装 Python（约 1 分钟）…"
      ExecWait '"$PLUGINSDIR\py-setup.exe" /quiet InstallAllUsers=0 PrependPath=1 TargetDir="$INSTDIR\Python"'
      ${If} ${FileExists} "$INSTDIR\Python\python.exe"
        StrCpy $R9 "$INSTDIR\Python\python.exe"
        DetailPrint "Python 安装完成"
      ${EndIf}
    ${Else}
      DetailPrint "Python 下载失败，跳过环境安装"
    ${EndIf}
  ${EndIf}

  ; ---- 创建虚拟环境并安装后端依赖 ----
  ${If} $R9 != ""
    DetailPrint "正在创建运行环境并安装依赖（首次约 2-5 分钟，请耐心等待）…"
    nsExec::ExecToLog '"$R9" -m venv "$INSTDIR\resources\backend\.venv"'
    nsExec::ExecToLog '"$INSTDIR\resources\backend\.venv\Scripts\python.exe" -m pip install -r "$INSTDIR\resources\backend\requirements.txt" --quiet'
    DetailPrint "后端依赖安装完成"
  ${Else}
    MessageBox MB_ICONEXCLAMATION "未能自动准备 Python 环境（可能无网络）。$\n中控台客户端界面可正常安装，但服务需手动运行安装目录内 resources\backend 下的启动脚本。"
  ${EndIf}

  ; ---- 桌面快捷方式：服务 ----
  CreateShortCut "$DESKTOP\中控台服务.lnk" "$INSTDIR\resources\console-service.bat" "" "$INSTDIR\resources\console-service.bat" 0
!macroend

!macro customUnInstall
  Delete "$DESKTOP\中控台服务.lnk"
!macroend
