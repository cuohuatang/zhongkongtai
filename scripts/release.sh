#!/usr/bin/env bash
# 四方同步发布：代码库(tag) + Win安装包 + DSH-Go Flutter APK + 网页，全部对齐到同一版本号
#
# ★ 强制确认规则（用户明确要求，长期有效）：
#   禁止自动推送 GitHub、禁止自动部署云服务器。
#   每次版本改动或新增功能，必须先向用户展示变更并询问：
#     「是否推送 GitHub + 部署云服务器升级上线？」
#   只有得到用户明确同意后，才允许带 --publish --confirmed-by-user 执行本脚本。
#   不带这两个参数时，本脚本只做本地构建，绝不触碰任何远端。
#
# 用法:
#   ./scripts/release.sh V0.x.y                              # 仅本地打包，零远端操作
#   ./scripts/release.sh V0.x.y --publish --confirmed-by-user # 用户已明确批准后四方同步
set -euo pipefail
cd "$(dirname "$0")/.."
VER="${1:?用法: release.sh V0.x.y [--publish --confirmed-by-user]}"
shift || true
PUBLISH=0
CONFIRMED=0
for arg in "$@"; do
  case "$arg" in
    --publish) PUBLISH=1 ;;
    --confirmed-by-user) CONFIRMED=1 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done
if [ "$PUBLISH" -eq 1 ] && [ "$CONFIRMED" -ne 1 ]; then
  echo "拒绝发布：缺少 --confirmed-by-user（必须先获得用户明确确认）" >&2
  exit 3
fi
ROOT=$(pwd)
NPM_VER="${VER#V}"   # npm 版本号不带 V 前缀

echo "== [1/7] 同步版本号（仅本地） =="
echo "$VER" > VERSION
node -e "
const fs=require('fs');
const p=JSON.parse(fs.readFileSync('desktop/package.json','utf8'));
p.version='$NPM_VER';
fs.writeFileSync('desktop/package.json', JSON.stringify(p,null,2)+'\n');
console.log('desktop ->','$NPM_VER');"
python3 - "$VER" <<'PY'
import re, sys
from pathlib import Path
ver = sys.argv[1]
# Flutter 中控台模块版本号
f = Path('third_party/dsh-Go/app/lib/ui/console/console_screen.dart')
if f.exists():
    s = f.read_text(encoding='utf-8')
    s2 = re.sub(r"(const Text\('(?:智能体|章鱼)中控台)(?: V\d+\.\d+\.\d+)?('\))", rf"\g<1> {ver}\g<2>", s)
    if s2 == s:
        s2 = s.replace("title: const Text('智能体中控台'),", f"title: const Text('智能体中控台 {ver}'),")
    f.write_text(s2, encoding='utf-8')
    print('flutter console ->', ver)
# 三端下载中心
d = Path('/workspace/中控台-三端下载中心.html')
if d.exists():
    s = d.read_text(encoding='utf-8')
    s = re.sub(r'V0\.\d+\.\d+', ver, s)
    d.write_text(s, encoding='utf-8')
    print('download center ->', ver)
PY

echo "== [2/7] 本地提交与打 tag（不推送） =="
if ! git diff --quiet || ! git diff --cached --quiet; then
  git add -A
  git commit -m "Release $VER: 四方同步发布"
fi
git tag -f "$VER"
if [ "$PUBLISH" -eq 1 ]; then
  if [ -f ~/.zk_github_token ]; then
    TOK=$(cat ~/.zk_github_token)
    git push "https://cuohuatang:${TOK}@github.com/cuohuatang/zhongkongtai.git" main || { echo "推送 main 失败，已中止发布" >&2; exit 4; }
    git push -f "https://cuohuatang:${TOK}@github.com/cuohuatang/zhongkongtai.git" "$VER" || { echo "推送 tag $VER 失败，已中止发布" >&2; exit 4; }
    echo "已按用户确认推送 main 与 tag $VER"
  fi
else
  echo "按发布确认规则：已跳过 git push（需用户确认后执行）"
fi

echo "== [3/7] 构建网页版源码包 =="
git archive --format=zip -o "/tmp/zk-source-$VER.zip" HEAD

echo "== [4/7] 构建 Win 安装包（内嵌后端+自动装环境） =="
BUILD=/tmp/zk-win-build
rm -rf "$BUILD"
mkdir -p "$BUILD"
# 排除历史误跟踪的 mobile/node_modules（含 .bin 目录/链接混排，解压会报 Directory renamed）
git archive HEAD | tar -x -C "$BUILD" --exclude='mobile/node_modules'
(cd "$BUILD/desktop" \
  && { [ -d node_modules ] || npm install --no-audit --no-fund --registry=https://registry.npmjs.org >/dev/null 2>&1; } \
  && { [ -d node_modules/electron/dist ] || (cd node_modules/electron && node install.js >/dev/null 2>&1); } \
  && node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));p.build.win.signAndEditExecutable=false;fs.writeFileSync('package.json',JSON.stringify(p,null,2)+'\n');" \
  && rm -rf dist \
  && { WINEDEBUG=-all npx electron-builder --win --x64 --publish never >/tmp/zk-win-build.log 2>&1 \
       || { echo "Win 首次构建失败，重试一次…"; WINEDEBUG=-all npx electron-builder --win --x64 --publish never >/tmp/zk-win-build.log 2>&1; }; })
if [ -s /tmp/zk-win-build.log ] && ! ls "$BUILD"/desktop/dist/*.exe >/dev/null 2>&1; then
  tail -30 /tmp/zk-win-build.log
fi
SETUP=$(ls "$BUILD"/desktop/dist/*.exe 2>/dev/null | head -1)
[ -n "$SETUP" ] || { echo "Win 安装包未生成" >&2; exit 1; }

echo "== [5/7] 构建 DSH-Go Flutter arm64 APK =="
APK=""
if [ -d third_party/dsh-Go/app ]; then
  FLUTTER_BIN=/opt/flutter-3.47/flutter/bin/flutter
  [ -x "$FLUTTER_BIN" ] || FLUTTER_BIN=flutter
  # 华为/国产 ROM 的安装校验会读取 v1(JAR) 签名；仅 v2 签名会误报「更新包与已安装应用的签名不一致」。
  # 上游 build.gradle.kts 在检测到 key.properties 时自动启用 v1+v2+v3 三方案签名，
  # 这里复用历史相同的 debug.keystore，证书不变 → 老用户仍可无缝覆盖升级。
  if [ -s "$HOME/.android/debug.keystore" ]; then
    cat > third_party/dsh-Go/app/android/key.properties <<EOF
storeFile=$HOME/.android/debug.keystore
storePassword=android
keyAlias=androiddebugkey
keyPassword=android
EOF
    echo "已启用 APK v1+v2+v3 三方案签名（复用历史同一证书）"
  fi
  (cd third_party/dsh-Go/app && "$FLUTTER_BIN" build apk --release --target-platform android-arm64 >/tmp/zk-flutter-build.log 2>&1) || {
    tail -30 /tmp/zk-flutter-build.log; echo "Flutter APK 构建失败" >&2; exit 1; }
  APK="third_party/dsh-Go/app/build/app/outputs/flutter-apk/app-arm64-release.apk"
  # 签名一致性护栏：历史所有版本均使用同一签名证书（SHA-256 dfa6f2ac…8849）。
  # 沙箱重建若生成新的 ~/.android/debug.keystore，会导致已安装用户升级时报「签名不一致」，发布前必须拦下。
  APKSIGNER=$(ls /opt/android-sdk/build-tools/*/apksigner 2>/dev/null | sort -V | tail -1)
  if [ -n "$APKSIGNER" ] && [ -s "$APK" ]; then
    CERT=$("$APKSIGNER" verify --print-certs "$APK" 2>/dev/null | awk -F': ' '/Signer #1 certificate SHA-256 digest/{print $2}')
    EXPECT="dfa6f2ac8071ab2bc23d599f38cc0b316a8d0bf57a329a102c0234cec79a8849"
    if [ "$CERT" != "$EXPECT" ]; then
      echo "APK 签名与历史版本不一致（$CERT != $EXPECT），会导致已安装用户无法覆盖升级；请先恢复 /root/.android/debug.keystore" >&2
      exit 1
    fi
    echo "APK 签名一致性校验通过：$CERT"
  fi
fi

echo "== [6/7] 上传 Release $VER =="
if [ "$PUBLISH" -ne 1 ]; then
  echo "按发布确认规则：已跳过 GitHub Release 上传与云服务器部署（需用户明确批准）"
  echo "== 本地构建完成：$VER（未推送、未上线） =="
  echo "SETUP=$SETUP"
  echo "APK=$APK"
  exit 0
fi
# TAG 说明规则：每个版本必须有说明，优先读 docs/release-notes/<VER>.md，否则用兜底模板
NOTES_FILE="$ROOT/docs/release-notes/$VER.md"
if [ -f "$NOTES_FILE" ]; then
  NOTES=$(cat "$NOTES_FILE")
else
  NOTES="代码库(tag) + Win安装包 + DSH-Go APK + 网页，同版本对齐。（提示：正式发布前请在 docs/release-notes/$VER.md 编写版本说明）"
fi
python3 - "$VER" "$SETUP" "${APK:-}" "/tmp/zk-source-$VER.zip" "$NOTES" <<'PY'
import subprocess, json, sys, os
ver, setup, apk, src, notes = sys.argv[1], sys.argv[2] or "", sys.argv[3] or "", sys.argv[4], sys.argv[5]
tok = open(os.path.expanduser("~/.zk_github_token")).read().strip()
def api(url, method="GET", data=None):
    cmd = ["curl","-s","-X",method,"-H",f"Authorization: Bearer {tok}",
           "-H","Accept: application/vnd.github+json"]
    if data: cmd += ["-H","Content-Type: application/json","-d",data]
    return json.loads(subprocess.run(cmd+[url],capture_output=True,text=True).stdout or "{}")
rel = api(f"https://api.github.com/repos/cuohuatang/zhongkongtai/releases/tags/{ver}")
if "id" not in rel:
    rel = api("https://api.github.com/repos/cuohuatang/zhongkongtai/releases","POST",
              json.dumps({"tag_name":ver,"name":f"{ver} 四方同步版","body":notes,"draft":False,"prerelease":False}))
else:
    # 已存在的 Release 也要保证说明为最新（每个版本必须有 TAG 说明）
    rel = api(f"https://api.github.com/repos/cuohuatang/zhongkongtai/releases/{rel['id']}","PATCH",
              json.dumps({"body":notes}))
rid = rel["id"]
# 删除同名旧资产，保证同名覆盖而不产生重复下载项
for a in rel.get("assets", []):
    subprocess.run(["curl","-s","-X","DELETE","-H",f"Authorization: Bearer {tok}",
                    f"https://api.github.com/repos/cuohuatang/zhongkongtai/releases/assets/{a['id']}"],
                   capture_output=True)
for name, path, ctype in [
    ("zhongkongtai-Win-Setup.exe", setup, "application/octet-stream"),
    ("zhongkongtai-android-dshgo.apk", apk, "application/vnd.android.package-archive"),
    ("zhongkongtai-source.zip", src, "application/zip"),
]:
    if not path or not os.path.exists(path): continue
    r = subprocess.run(["curl","-s","-X","POST","-H",f"Authorization: Bearer {tok}",
        "-H","Content-Type: "+ctype,
        f"https://uploads.github.com/repos/cuohuatang/zhongkongtai/releases/{rid}/assets?name={name}",
        "--data-binary", f"@{path}"],capture_output=True,text=True)
    d = json.loads(r.stdout)
    print(("✓ " if "id" in d else "✗ ") + name, d.get("browser_download_url", d.get("message","")))
PY
echo "== [7/7] 部署云服务器升级上线 =="
node /root/.codebuddy/skills/sites/scripts/publish.js \
  --dir "$ROOT" \
  --install-cmd "pip3 install -r requirements.txt" \
  --start-cmd "cd $ROOT && python3.11 -m uvicorn server.main:app --host 0.0.0.0 --port \$PORT"
echo "== 完成：$VER 四方已对齐并上线 =="
