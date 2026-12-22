# 安卓版（Capacitor 在线壳）

一套 WebView 壳加载中控台地址,UI 全部复用 `web/`,不重写。

## 产物
- `zhongkongtai-android.apk`(约 3.6MB,兼容 Android 5.1+)
- 首次打开填一次中控机地址,存 localStorage 自动连接
- 中控台界面更新只需更新服务端 `web/`,APK 无需重装

## 重新打包
```bash
cd mobile
npm install                    # Node >= 18,Capacitor 6
npx cap sync android
cd android && ./gradlew assembleDebug
# 产物: android/app/build/outputs/apk/debug/app-debug.apk
```

需要 Android SDK(platforms;android-34 + build-tools;34.0.0),`local.properties` 写 `sdk.dir` 指向 SDK 路径(此文件不入库)。

## 结构
- `www/index.html` 启动页:填中控机地址 → 跳转
- `capacitor.config.json`:`allowNavigation:["*"]` + `allowMixedContent`(兼容 http 中控机)
