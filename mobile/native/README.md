# LearnGraph Android 相机优化版

Android 使用独立版本，从 0.16.7（版本代码 45）继续递增。应用连接服务器加载 Web 界面，支持批量拍摄、拨盘变焦、点按对焦、相册导入、语音和下载。

在仓库根目录使用 JDK 21 和 Android SDK 35，设置 `JAVA_HOME` 和 `ANDROID_HOME`。

```sh
npm --prefix mobile test
npm --prefix mobile run build
```

面向 ARM64 手机的 APK 位于 `mobile/native/app/build/outputs/apk/compact/app-arm64-v8a-compact.apk`。Compact 使用本机调试签名，覆盖安装需要沿用同一证书。`apk:camera` 与 `apk:compact` 都调用默认构建。调试版使用 `npm --prefix mobile run apk:debug`。

版本由 `app/build.gradle.kts` 中的 `versionName` 和 `versionCode` 控制。发版时递增两项，同步 `mobile/package.json` 及其锁文件，并核对包名 `com.learngraph.mobile`、架构、签名和版本。
