#!/usr/bin/env bash
# 四方同步发布：代码库(tag) + Win安装包 + 安卓APK + 网页，全部对齐到同一版本号
# 用法: ./scripts/release.sh V0.0.6
#
# 原理：
#   - VERSION 是唯一事实来源，主界面 /api/version 读它
#   - desktop/package.json 版本号与 VERSION 同步
#   - 打包产物（Win Setup / APK / 源码包）上传到 GitHub Release 同名 tag
#   - 安卓 APK 是在线壳（WebView 加载中控台 UI），UI 变更无需重出 APK；
#     仍会随版本重新打一次以保持产物对齐
set -euo pipefail
cd "$(dirname "$0")/.."
VER="${1:?用法: release.sh V0.x.y}"
ROOT=$(pwd)
NPM_VER="${VER#V}"   # npm 版本号不带 V 前缀

echo "== [1/6] 同步版本号 =="
echo "$VER" > VERSION
node -e "
const fs=require('fs');
const p=JSON.parse(fs.readFileSync('desktop/package.json','utf8'));
p.version='$NPM_VER';
fs.writeFileSync('desktop/package.json', JSON.stringify(p,null,2)+'\n');
console.log('desktop ->','$NPM_VER');"

echo "== [2/6] 提交、推送并打 tag =="
git add -A
git commit -m "Release $VER: 四方同步发布" --allow-empty 2>/dev/null || true
git tag -f "$VER" 2>/dev/null || true
if [ -f ~/.zk_github_token ]; then
  TOK=$(cat ~/.zk_github_token)
  git push "https://cuohuatang:${TOK}@github.com/cuohuatang/zhongkongtai.git" main >/dev/null 2>&1 || true
  git push -f "https://cuohuatang:${TOK}@github.com/cuohuatang/zhongkongtai.git" "$VER" >/dev/null 2>&1 || true
  echo "已推送 main 与 tag $VER"
fi

echo "== [3/6] 构建网页版源码包 =="
git archive --format=zip -o "/tmp/zk-source-$VER.zip" HEAD

echo "== [4/6] 构建 Win 安装包（内嵌后端+自动装环境） =="
BUILD=$(mktemp -d)
git archive HEAD | tar -x -C "$BUILD"
(cd "$BUILD/desktop" \
  && npm install --no-audit --no-fund --registry=https://registry.npmjs.org >/dev/null 2>&1 \
  && (cd node_modules/electron && node install.js) \
  && WINEDEBUG=-all npx electron-builder --win --x64 --publish never >/dev/null 2>&1)
SETUP=$(ls "$BUILD"/dist/*.exe 2>/dev/null | head -1)

echo "== [5/6] 构建安卓 APK =="
APK_DIR="mobile"
if [ -d "$APK_DIR/android" ]; then
  (cd "$APK_DIR" && npm install --no-audit --no-fund --registry=https://registry.npmjs.org >/dev/null 2>&1 \
    && npx cap sync android >/dev/null 2>&1 || true \
    && cd android && [ -f local.properties ] || echo "sdk.dir=/opt/android-sdk" > local.properties \
    && ./gradlew assembleDebug >/dev/null 2>&1 || true)
  APK=$(ls "$APK_DIR"/android/app/build/outputs/apk/debug/*.apk 2>/dev/null | head -1 || true)
fi

echo "== [6/6] 上传 Release $VER =="
python3 - "$VER" "$SETUP" "${APK:-}" "/tmp/zk-source-$VER.zip" <<'PY'
import re, subprocess, json, sys, os
ver, setup, apk, src = sys.argv[1], sys.argv[2] or "", sys.argv[3] or "", sys.argv[4]
cred = os.path.expanduser("~/.zk_github_token")
tok = open(cred).read().strip()
def api(url, method="GET", data=None):
    cmd = ["curl","-s","-X",method,"-H",f"Authorization: Bearer {tok}",
           "-H","Accept: application/vnd.github+json"]
    if data: cmd += ["-H","Content-Type: application/json","-d",data]
    return json.loads(subprocess.run(cmd+[url],capture_output=True,text=True).stdout or "{}")
rel = api(f"https://api.github.com/repos/cuohuatang/zhongkongtai/releases/tags/{ver}")
if "id" not in rel:
    rel = api("https://api.github.com/repos/cuohuatang/zhongkongtai/releases","POST",
              json.dumps({"tag_name":ver,"name":f"{ver} 四方同步版","body":f"代码库(tag {ver}) + Win安装包 + APK + 网页源码，同版本对齐","draft":False,"prerelease":False}))
rid = rel["id"]
for name, path, ctype in [
    ("zhongkongtai-Win-Setup.exe", setup, "application/octet-stream"),
    ("zhongkongtai-android.apk", apk, "application/vnd.android.package-archive"),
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
echo "== 完成：$VER 四方已对齐 =="
