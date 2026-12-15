# Android 0.16.2 修复与验收

本修复基于 0.16.0 对应提交 `fbe2f1e`，保留整页 WebView 客户端，不引入 0.18 的原生聊天界面。包版本为 `0.16.2 / versionCode 40`。

## 修复范围

- 相机使用现有 CameraX，支持同一页面连续拍摄、缩略图删除、前后摄像头切换和统一完成，每批最多 10 张。
- 连拍页采用深色原生布局、大尺寸快门、浅蓝完成按钮、带序号与删除入口的缩略图；保持原有批量拍摄和文件选择语义。
- 支持双指变焦、原生倍率滑杆与 1 倍复位，调用 CameraX 的实际相机控制，不缩放取景控件冒充变焦。范围由当前镜头提供；切换镜头后重置，等待原生变焦操作完成后才允许拍摄。不支持变焦的镜头不展示控制条。
- JPEG 在 IO 线程逐张采样、旋转和压缩，最长边采样目标为 1600 像素，每张不超过 1,000,000 字节。位图显式释放，不同时保留整批原图。
- 复用既有网页照片回调，等待每张异步回调完成后再投递下一张。文件选择通道返回真实 URI，并补齐取消回调。
- 网页文件输入仍遵守原有单选/多选约束；原生“现场拍照”入口支持每批 10 张，不让单选输入悄悄丢弃多余照片。
- Activity、WebView 和权限请求的持有关系与生命周期清理得到修正；拒绝来自旧 Activity 的迟到相机结果。
- 通知轮询增加 8 秒整轮预算、单次 4 秒 HTTP 期限、请求取消、单飞保护及 2 MiB 响应上限。退出信息中实际观察到过通知广播 ANR。
- 渲染进程死亡后销毁旧 WebView，再创建新实例；一分钟内最多自动恢复两次，避免无限重启。
- 网络注册、切换及恢复不再刷新健康的通话页面；通过网络事件交给网页传输层恢复。只有主文档确实加载失败时才重试导航。
- 修复麦克风权限请求替换、取消及页面销毁时的竞态，并校验来源的协议、主机和端口。

## 验收状态（2026-12-11）

- 24 项 JVM 单元测试通过；Debug 和本地签名 Compact 包构建通过。
- Compact 包包含批量相机，不包含 Debug 验收 Activity；签名与本机原有调试签名一致。
- 包含美化与变焦的候选包在手机独立包 `com.learngraph.mobile.v016repair` 上通过完整七组回归：连续拍 3 张并删除 1 张、内存回收信号后保持页面及逐张受限回传；取消回调；双 URI 回调；十张上限及串行回传；麦克风打开与释放 20 次；5 秒本地双向 WebRTC 音频；替换宿主 Activity 后仍可拍照。
- 变焦专项通过：双指放大与缩小、触摸滑杆、1 倍复位、上下界限制、切换前后镜头后重置、变焦后连续拍两张。此手机后摄报告范围为 `0.6–10×`，实测两个边界均可到达；专项等待 CameraX 操作 future 成功，不只检查倍率文字。测试手势须跨过此手机系统的最小缩放跨度（475 物理像素）。
- 真机截图前后均为 `1280×2772`、两张照片状态；新增变焦控件在取景区内部，倍率、滑杆、复位按钮没有相互覆盖。记录在原工作区 `logs/android-v016-camera-zoom/`；`zoom-state.json`、`zoom-validation.txt` 和 `device-validation.txt` 分别保存专项数值与完整回归结果。
- 真实渲染进程崩溃恢复、远端助手长通话及远端 ASR/模型/TTS/代理链路尚未完成真机验收。本地双向音频通过不能证明远端链路稳定。
- 未复现和证明所有高资源占用退出的根因；系统正常回收后台进程与应用崩溃需要分开看待。
- 期间检测到主应用版本被其他操作更新，故本轮采用独立包验收，未覆盖主应用，也未清除其数据。

## 构建

使用 JDK 21 设置 `JAVA_HOME`，Android SDK 设置 `ANDROID_HOME`。从 `mobile/native` 运行：

```powershell
./gradlew.bat :app:testDebugUnitTest :app:assembleCompact
```

Compact 产物是 `app/build/outputs/apk/compact/app-arm64-v8a-compact.apk`，使用本机 Debug key，仅供本地测试；正式发布应使用自己的发布密钥。

## 独立真机回归

```powershell
./gradlew.bat :app:assembleDebug '-PvalidationApplicationIdSuffix=.v016repair'
adb install -r -g app/build/outputs/apk/debug/app-arm64-v8a-debug.apk
```

回仓库根目录运行：

```powershell
./mobile/native/tools/Test-V016Device.ps1 -OutputDirectory "$PWD/logs/android-v016-repair"
```

变焦专项（完成后留在有两张照片的相机页）：

```powershell
./mobile/native/tools/Test-V016Device.ps1 -OutputDirectory "$PWD/logs/android-v016-camera-zoom" -ZoomOnly
```

脚本只接受独立验收包名。验收页仅在 Debug 包内，入口受系统 `DUMP` 权限保护。测试照片和麦克风音频不会上传到服务器；双向音频用例仅使用同一页面内的两个本地 WebRTC peer，不能替代远端 ASR、模型、TTS 和代理链路的验收。

完整回归只有完成全部检查后才输出 `ALL DEVICE REGRESSIONS PASSED`；变焦专项独立输出 `ALL ZOOM REGRESSIONS PASSED`。设备断开或只读自动化命令失败时，部分 `PASS` 不能作为整轮通过证据。
