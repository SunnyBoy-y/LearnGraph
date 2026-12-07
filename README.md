<p align="center">
  <img src=".github/assets/learngraph-readme-hero.png" alt="LearnGraph：一张会随学习持续生长的知识路线图" width="100%">
</p>

<h1 align="center">LearnGraph · Windows Desktop</h1>

<p align="center">
  <strong>从一个目标出发，在 Windows 桌面上和 AI 一起学习、实践与成长。</strong><br>
  <span>Flutter 桌面重写 · WebView2 · 自托管工作区</span>
</p>

<p align="center">
  <img alt="Flutter" src="https://img.shields.io/badge/Flutter-3.50.2-02569B?logo=flutter&logoColor=white">
  <img alt="Dart" src="https://img.shields.io/badge/Dart-3.14.2-0175C2?logo=dart&logoColor=white">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-x64-0078D6?logo=windows&logoColor=white">
  <img alt="WebView2" src="https://img.shields.io/badge/WebView2-1.0.2903.40-0F6CBD">
  <a href="https://github.com/SunnyBoy-y/LearnGraph"><img alt="upstream" src="https://img.shields.io/badge/upstream-SunnyBoy-y%2FLearnGraph-08745C"></a>
</p>

> 本仓库是 [SunnyBoy-y/LearnGraph](https://github.com/SunnyBoy-y/LearnGraph) 的 fork，新增了 **Flutter Windows 桌面端重写**。后端 API、数据库、网页路由和 Android 客户端保持上游实现；桌面端只负责连接与窗口承载。

## 这个 fork 重写了什么

原项目通过浏览器或 Android 客户端访问自托管工作区。本 fork 增加了独立的 **Windows x64 桌面客户端**：

| 层 | 实现 | 说明 |
| --- | --- | --- |
| 连接界面 | Flutter + Dart | 中文连接页、服务根地址校验、自动重连、错误反馈 |
| 窗口 | Win32 原生 | 可调整窗口、DPI 适配、中文菜单、任务栏图标 |
| 页面承载 | WebView2 | 顶层加载原 React 前端，保留所有业务路由、认证与数据格式 |
| 分发 | 静态 WebView2 Loader | 固定 SDK 版本、SHA-256 校验、支持离线构建路径 |

**假设**：用户在本机或局域网部署 LearnGraph 服务，并在 Windows 10/11 x64 电脑上用它学习；因此采用“Flutter 管理连接 + WebView2 承载原页面”的重写方式，而不是复制后端或修改业务代码。

## 保留的原有能力

- 登录、改密、工作区选择与切换、管理员安装
- 学习图谱、练习与测评、证据与记忆、学习目标与报告
- Agent 流式对话、资料上传与溯源问答、文献检索
- 交互式子应用预览、定时任务、设置中心

所有业务数据仍在原服务端（SQLite/PostgreSQL），桌面端不导入、不转换、不复制数据库。认证令牌与使用痕迹由 WebView2 的独立 profile 按来源隔离保存。

## 发行版启动

1. 先启动 LearnGraph 服务（Docker Compose 或源码开发方式均可）。
2. 在 Releases 下载 `LearnGraph-Windows-x64.zip`，**完整解压**到同一目录。
3. 双击 `learngraph.exe`，填写服务根地址。本机 Compose 默认是 `http://127.0.0.1:18000`；源码开发默认 Vite 地址是 `http://127.0.0.1:5173`。
4. 用原账号登录。窗口顶部菜单提供返回连接页、后退、前进与刷新。

运行依赖：Microsoft Edge WebView2 Evergreen Runtime 与 Microsoft Visual C++ x64 运行库。下载地址见 [desktop/README.md](desktop/README.md)。

## 从源码构建

需要 Windows x64、Flutter 3.50.2 / Dart 3.14.2、Visual Studio 2022 Build Tools（MSVC x64、C++ CMake 工具、Windows SDK）。在 `desktop/` 目录执行：

```powershell
flutter pub get
flutter analyze
flutter test
flutter run -d windows
```

打包：

```powershell
flutter build windows --release
$release = 'build\windows\x64\runner\Release'
Compress-Archive -Path "$release\*" -DestinationPath '..\LearnGraph-Windows-x64.zip' -Force
```

离线构建可在首次配置前设置 `LEARNGRAPH_WEBVIEW2_SDK` 指向已解压的 WebView2 1.0.2903.40 NuGet 包目录。详见 [desktop/README.md](desktop/README.md)。

## 目录

| 路径 | 内容 |
| --- | --- |
| `desktop/lib/` | Flutter 连接页、地址校验、设置持久化 |
| `desktop/test/` | Dart 单元与 Widget 测试 |
| `desktop/windows/runner/` | Win32 窗口、菜单、WebView2 集成、导航管控 |
| `desktop/README.md` | 桌面端依赖、启动、打包、兼容矩阵 |
| `desktop/VERIFICATION.md` | 构建、E2E 与上游回归验证记录 |
| `frontend/`, `backend/`, `sandboxd/`, `mobile/native/` | 上游原实现 |

## 验证摘要

- `flutter analyze` 0 问题；`flutter test` 4/4；Windows x64 Release 构建通过。
- 真实 Release 窗口 E2E 11/11：登录、对话与历史恢复、图谱、练习、上传持久化、菜单返回重连、重启保持登录。
- 上游回归：前端 Vitest 2003 用例通过；后端核心 pytest 57 用例通过。
- 未验证：真实第三方模型与语音/麦克风/OAuth、Docker 沙箱、PostgreSQL、跨屏 DPI 与干净机器部署。详见 [desktop/VERIFICATION.md](desktop/VERIFICATION.md)。

## License

沿用上游 [MIT License](LICENSE)。本 fork 的重写部分同样以 MIT 发布。
