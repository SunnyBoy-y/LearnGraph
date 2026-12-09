# LearnGraph 纯 Flutter Windows 桌面版

平台假设：使用 Windows 10/11 x64 电脑进行单人本地学习，应用以完整解压目录便携运行。

## 发行包启动

1. 完整解压 `LearnGraph-Windows-x64.zip` 到有写入权限的目录，例如 `D:\Apps\LearnGraph`。
2. 双击 `learngraph.exe`。保留同目录 `flutter_windows.dll`、`data/`；不要只复制 exe。
3. 首次启动会创建 `LearnGraphData/settings.json` 和 `LearnGraphData/learngraph.json`。打开知识图谱可创建和编辑内容，其余离线页面可直接使用。
4. AI 为可选功能。在「设置」中填写模型 Base URL、模型名、可选 API Key，点击「测试连接」并保存。需要自行安装模型服务或使用现有 OpenAI 兼容服务。

本版没有 WebView2、工作区地址连接页和后台 FastAPI 依赖，也不启动浏览器。缺少 MSVC 系统 DLL 时安装 [VC++ 2015–2022 x64 运行库](https://aka.ms/vs/17/release/vc_redist.x64.exe)。本包不包含模型权重。

## 常用操作

- 图谱：新建图谱后增加节点，单击选中，长按拖动调整节点位置，拖动画布平移、滚轮缩放；右侧修改名称/备注、切换掌握状态、连线或删除；双击节点开始关联对话。AI 生成从学习主题创建节点及关系，需要已配置模型。
- 对话：创建会话、发送问题，逐步显示回复正文，可停止生成。切换页面保留草稿和生成状态。将有用回复存入记忆，后续相关问题会检索本地记忆。
- 练习：手工创建选择题或简答题，也可请求模型生成题目。简答采用关键词规则评分，结果供自测参考；非语义模型判分。
- 资料：通过 Windows 文件选择器导入文本或 DOCX，或粘贴正文。原文件副本保存在本地附件目录。支持检索、摘要及基于正文对话。PDF、扫描件、音视频暂需先转换成文本。
- 反思：手写学习记录、关联知识点，可让模型追问。目标页记录学习分钟数并规划每周时段，当前不运行后台定时任务。

## 数据、临时文件与备份

所有**应用主动生成的运行文件**都放在 exe 同级 `LearnGraphData/` 内：

| 路径 | 用途 |
| --- | --- |
| `settings.json` | 模型地址/密钥、主题和称呼 |
| `learngraph.json` | 图谱、会话、题目、作答、资料正文、记忆、反思、目标、日程 |
| `attachments/` | 导入资料原件副本 |
| `cache/tmp/` | 启动器在引擎启动前设定的 `TEMP` / `TMP` |
| `cache/restore-*` | 恢复时暂存，成功后清理 |
| `cache/attachments-before-*` | 恢复前附件快照 |
| `exports/` | JSON 桌面备份及恢复前自动备份 |
| `imports/` | 用户导入的原始 JSON/ZIP 包 |
| `*.tmp`、`*.corrupt-*` | 原子写入中间文件、损坏数据恢复副本 |

路径按 `Platform.resolvedExecutable` 定位，与启动时工作目录无关。只读目录会报告错误，请把整个程序目录移至可写位置；应用不会静默换到 AppData。Windows 自身的 Prefetch、事件日志、显卡驱动缓存不受应用目录设置控制。

「设置 → 导出全部数据」生成桌面 JSON 备份，包含正文与附件，总附件上限 100 MiB。备份去除 API Key；本机 `settings.json` 中的密钥为明文，整个目录含私人学习内容，请按需要保管。

「恢复/导入」可选择本版 JSON 备份或上游工作区导出 ZIP。导入替换当前库前自动备份并留存原包；校验失败保留现有数据。桌面备份恢复时，仅在服务地址相同时保留当前机器的 API Key；恢复不同模型地址后请重新填写。迁移到新电脑时重新填写密钥，或退出后直接复制整个程序目录。

上游 ZIP 会转换兼容内容，原文件仍留在 `imports/`。这不是 SQLite/PostgreSQL 数据库原位接管，也不提供服务端同步；完整映射与边界见 [MIGRATION.md](MIGRATION.md)。

## 构建依赖

本次工具链：Flutter **3.50.2** / Dart **3.14.2**，Visual Studio Build Tools 2022（MSVC x64、C++ CMake 工具、Windows SDK）。最低版本由 `pubspec.yaml` 声明；推荐使用上述已验证版本。

应用依赖锁定于 `pubspec.lock`，主要依赖包括 Material UI、HTTP、path、archive 与 crypto。原生系统文件选择通过小型 MethodChannel 调用 Win32 API，没有文件选择插件、WebView2 SDK/NuGet 下载依赖。UI 采用中文字体回退和 Material 3 主题，最小客户区 960×640 逻辑像素，默认窗口 1280×800，随 DPI 调整。

在含 `pubspec.yaml` 的目录执行；完整仓库为 `desktop/`，独立 Flutter 源码包为 `LearnGraph-Flutter/`：

```powershell
flutter doctor -v
flutter pub get
flutter analyze --no-pub
flutter test --no-pub --reporter expanded
flutter run -d windows
```

本次会话的工具链路径仅适用于本机：

```powershell
. 'F:\WorkSpace\.cache\flutter-windows\env.ps1'
cd 'F:\WorkSpace\LearnGraph-desktop\desktop'
flutter pub get --offline
```

普通开发机只需将 Flutter 加入 PATH，无需使用这段环境脚本。

## 打包

先关闭运行中的 LearnGraph，执行：

```powershell
flutter build windows --release --no-pub
powershell -ExecutionPolicy Bypass -File scripts/package.ps1 -SkipBuild
```

或一条命令重新解析依赖、分析、测试、构建并打包：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/package.ps1
```

输出位于 `build/packages/`：`LearnGraph-Windows-x64.zip`、`LearnGraph-Flutter-Source.zip`、`SHA256SUMS.txt`。脚本排除个人 `LearnGraphData/`、构建缓存与 Flutter ephemeral 文件。源码 ZIP 是可独立构建的 Flutter 工程，不包含上游 Web 服务的大体积源码；完整改动源码同时保留在本仓库。

```powershell
Get-FileHash build/packages/LearnGraph-Windows-x64.zip -Algorithm SHA256
```

## 改动清单与验证

- `lib/core/`：exe 相对路径、严格 JSON 存储与恢复、模型 HTTP/SSE、状态、平台桥接、桌面备份及工作区转换。
- `lib/ui/`：9 个原生页面、图谱画布、保留页面状态、中文界面。
- `windows/runner/`：移除 WebView2、COM 初始化、便携临时目录、单实例、DPI/窗口约束、系统文件选择。
- `test/`：存储、备份、导入、模型协议与 GUI 行为验证。
- `scripts/package.ps1`：可重复打包与 SHA-256 清单；根 README 改为桌面入口，原 Web 说明保存在 `README.web.md`。

实测结果、证据及未验证项见 [VERIFICATION.md](VERIFICATION.md)。本地版本与旧 GitHub `v0.7.0-windows` 资产不同；本轮未更新远程仓库或 Release。
