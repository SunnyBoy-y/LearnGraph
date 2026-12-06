# LearnGraph Windows 桌面端

**平台假设**：仓库已经采用独立客户端连接自托管工作区的部署方式，本次假定使用者在 Windows 10/11 x64 电脑上访问这套服务，因此选择 Flutter Windows 和系统 WebView2 运行时。

## 从发行包启动

1. 准备一个可用的 LearnGraph 服务。已有部署可以直接使用。首次在本机部署，可在仓库根目录执行 `docker compose up -d --build`。默认工作区地址是 `http://127.0.0.1:18000`，健康检查为 `http://127.0.0.1:18000/api/v1/health`，交互式子应用预览使用 `18001` 端口。
2. 在 Windows x64 上安装 [Microsoft Edge WebView2 Evergreen Runtime](https://developer.microsoft.com/microsoft-edge/webview2/) 和 [Microsoft Visual C++ x64 运行库](https://aka.ms/vs/17/release/vc_redist.x64.exe)（系统已安装时可跳过）。将发行 ZIP **完整解压**到同一目录，双击 `learngraph.exe`。旁边的 `flutter_windows.dll` 和 `data` 目录均为运行依赖。
3. 首次启动时填写**网页服务的根地址**，点击「打开工作区」。本机 Compose 部署使用默认地址，远程部署填写该站点的 HTTPS 根地址。用现有账号登录。全新 Compose 实例的管理员用户名是 `admin`，初始临时密码见该实例第一次启动的日志。
4. 后续启动会使用上次成功连接的地址。窗口顶部的「工作区」菜单提供后退、前进、刷新和「返回连接页」。切换服务器时先返回连接页。服务停机、地址错误或 WebView2 缺失时，连接页会显示错误；修复后可以直接重试。

如果使用上游源码开发服务，先在仓库根目录运行 `npm run dev:install`，以后用 `npm run dev`。该方式需要 Node.js 20+、npm 10+、Python 3.11+ 和 uv；在桌面连接页填写 Vite 的 `http://127.0.0.1:5173`。`8000` 是此开发模式下的 API 端口。后端沙箱、模型、语音等功能仍使用原工作区的配置。详见[仓库说明](../README.md)与[部署文档](../docs/deployment-and-updates.md)。

## 从源码构建

在 Windows x64 准备 Flutter SDK（本次使用 **3.50.2 / Dart 3.14.2**）、Git，以及带「使用 C++ 的桌面开发」、MSVC x64、C++ CMake 工具和 Windows SDK 的 Visual Studio 2022 或 Build Tools。将 `flutter/bin` 加入当前终端的 PATH。客户端依赖列在 [pubspec.yaml](pubspec.yaml)，应用的解析版本由 [pubspec.lock](pubspec.lock) 锁定。

在仓库根目录的 PowerShell 中执行：

```powershell
cd desktop
flutter doctor -v
flutter pub get
flutter analyze
flutter test
flutter run -d windows
```

打包时退出调试实例，在 `desktop` 目录执行：

```powershell
flutter build windows --release
$release = 'build\windows\x64\runner\Release'
Compress-Archive -Path "$release\*" -DestinationPath 'build\LearnGraph-Windows-x64.zip' -Force
```

CMake 首次配置会从 NuGet 下载 `Microsoft.Web.WebView2` **1.0.2903.40**，校验 SHA-256，并静态链接它的 Loader。离线构建机可以从联网机器拷贝已解压的同版本 `.nupkg`，在首次配置工程前设置下列变量，再执行上述构建命令。若已用不同路径配置过 CMake，在 `desktop` 目录运行 `flutter clean` 和 `flutter pub get` 后重新构建。

```powershell
$env:LEARNGRAPH_WEBVIEW2_SDK = 'D:\SDKs\Microsoft.Web.WebView2.1.0.2903.40'
# 此目录应包含 build\native\include\WebView2.h 和 build\native\x64\WebView2LoaderStatic.lib
```

## 迁移与兼容

本次使用上游提交 `b1e1b18f45999c0820f2503287098a901d75f321`。`frontend` 是使用 React Router 的 React/TypeScript 单页应用，`backend` 是 FastAPI，`sandboxd` 提供 Docker 沙箱。`mobile/native` 是独立的 Kotlin/GeckoView 客户端。Windows 采用相同的服务连接模式，由 Flutter 管理连接界面，Win32 在同一窗口中将 WebView2 作为顶层页面载入服务提供的原前端。

| 原有能力 | 桌面端处理 |
| --- | --- |
| 登录、改密、工作区切换、设置 | 继续由原认证页面和路由处理；工作区请求头、令牌生命周期和服务端权限逻辑由上游维护。 |
| 图谱、学习计划、练习、报告、长期记忆 | 加载原有 `/w/:workspaceId/...` 页面，继续读写服务端使用的 SQLite 或 PostgreSQL。无需导入、转换或复制数据库。 |
| Agent 对话、流式消息与语音 | 原页面直接使用同一服务的 API 和实时通道。麦克风仍要求 HTTPS 或可信本机地址、Windows 麦克风权限以及 WebView2 的站点授权。 |
| 上传文档、资源、子应用预览 | 文件选择和下载交给 WebView2，预览保留原页面的 iframe 来源隔离。远程部署的预览地址也需可从桌面电脑访问。 |
| 外部资料与链接 | 同源页面留在工作区。用户触发的外部 HTTP(S) 链接可经确认在系统浏览器打开。 |

服务器地址保存在 `%LOCALAPPDATA%\LearnGraph\workspace.txt`。WebView2 使用独立的 `%LOCALAPPDATA%\LearnGraph\WebView2` 配置目录，站点存储按来源隔离。首次桌面登录需重新认证。浏览器里的登录态、未同步草稿和离线队列不会自动复制；同一账号和工作区的已同步数据可在两端访问。切换账号可用原页面的退出登录。

## 改动清单

- [lib/main.dart](lib/main.dart) 和 [lib/workspace.dart](lib/workspace.dart) 实现中文连接页、根地址校验、自动重连与错误反馈。
- [windows](windows) 提供 x64 原生启动器、窗口与 DPI 适配、工作区菜单、WebView2 生命周期及 Flutter 平台通道。异步导航失败会返回连接页。
- [test/workspace_test.dart](test/workspace_test.dart) 验证地址规范化、设置保存、无效输入和连接错误后的重试。
- 上游根 README 增加桌面端入口；服务端、数据库 schema、网页路由与 Android 客户端均使用原实现。

实际验证范围与环境见[验证记录](VERIFICATION.md)。
