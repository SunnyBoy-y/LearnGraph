# Windows 原生 Flutter 桌面版验证记录

验证日期：2026-12-09。本记录适用于本次本地 **1.0.0+1** 原生重写；旧 `v0.7.0-windows` WebView2 版的验证记录与发行包不适用于本版。上游基线为 `b1e1b18f45999c0820f2503287098a901d75f321`。

## 工具链与自动验证

| 检查 | 最终结果 |
| --- | --- |
| 系统 | Windows 11 家庭版中文版、Build 26300、AMD64 |
| Flutter / Dart | Flutter 3.50.2 stable，Dart 3.14.2 |
| 原生工具 | Visual Studio Build Tools 2022、MSVC x64、Windows SDK |
| `flutter analyze --no-pub` | 通过，No issues found，4.9 秒 |
| `flutter test --no-pub --reporter expanded` | **81/81 通过**，9 秒，无失败与点击命中告警 |
| `flutter build windows --release --no-pub` | 通过，从新的 Windows 构建目录生成，40.6 秒 |
| PowerShell 打包脚本语法 | 通过，ParseErrors=0 |

81 项测试包括：

- 核心模型、目录与离线存储 21 项；存储回归 12 项，覆盖损坏文件副本、读取失败保护、严格类型/版本/日期/重复 ID 校验、写入失败与原子替换。
- 模型接口 14 项，覆盖中文 UTF-8 任意网络分块、多行 SSE、`[DONE]`、JSON 响应、HTTP 401/403/429/500、响应头/响应体超时、取消后再次生成、并发取消与损坏事件。
- 备份恢复 7 项，覆盖附件、去除 API Key、恢复前自动备份、原包归档、无效数据保护、路径校验、不同模型地址清除本机密钥。
- 工作区 ZIP 导入 9 项，覆盖清单与数据映射、桌面 schema 校验、A/B 答案与作答转文本、未映射题型提示、错误版本/哈希/工作区、路径越界、声明条目数量和展开体积上限。
- GUI 14 项，覆盖 1280×800 与 960×640 的九页导航和布局、六节点画布平移/长按移动/磁盘重载、节点增删改/关系/状态、离线选择题与简答题、资料/记忆/反思、目标加时对应卡片、周日程开关、设置保存、跨页草稿、流式会话隔离、数据替换时旧请求失效、AI 图谱有效/无效 JSON 原子保存、TXT/DOCX 正文与附件副本、PDF 格式说明。
- 设置 GUI 4 项，覆盖导出、确认恢复、取消恢复和无效模型地址保留原配置。

GUI 测试只替换模型网络边界，使用生产页面、AppState 和本地磁盘仓库。设置测试以平台通道模拟文件选择结果；本轮未手动点选真实 Win32 文件对话框。

## 本轮修复

- 页面使用 IndexedStack 保留草稿，恢复或清空数据通过 dataRevision 重建页面，避免旧对象写回新库。
- 图谱使用 InteractiveViewer 平移和缩放；长按拖动节点，避免与画布平移手势竞争。
- 对话生成时输入框保持只读，停止按钮仍可点击；停止、重发和生成途中删除会话使用任务序号隔离，旧请求的增量、完成与错误不覆盖新任务。
- 应用启动前设置进程 TEMP/TMP 为 exe 同级 LearnGraphData/cache/tmp，保留 COM 初始化；每份便携目录使用单实例互斥。
- 备份导出上限 150 MiB，附件总量 100 MiB；工作区 ZIP 输入上限 256 MiB，展开上限 512 MiB，单条目 64 MiB、最多 20,000 条目。

## 发布构建与实际窗口

- 干净 Release 目录共 12 个文件，约 28.32 MiB；包含 learngraph.exe、flutter_windows.dll、AOT 应用、字体、许可及 Flutter 资源。目录扫描确认 0 个 WebView 文件、没有 LearnGraphData。测试使用独立复制目录，个人及夹具数据未进入发行包。
- 从 `C:\Windows` 作为工作目录启动本地发行程序，显示标题为 LearnGraph 的 1280×800 原生窗口，进程响应正常。首次自动创建 exe 同级 LearnGraphData、settings.json、learngraph.json 和 cache/tmp。实际启动日志仅有 Impeller 后端信息，未见此前 COM 初始化失败。
- 真实窗口的概览和设置页已操作、截图及 Windows OCR 读取；设置页显示本次程序目录，保存操作实际写入同级配置。截图为 final-startup/window.png 与 final-settings/window.png。
- REA 静态 PE 导入检查完整解析 17 个 DLL、163 个函数，观察到 Flutter 引擎、COM 初始化和 GetOpenFileNameW；没有标准或延迟导入的 WebView2 DLL。动态加载存在与否只由此项静态结果不作推断，结合源码和干净文件清单核对。
- 本机回环测试服务 `/v1/models` 和 SSE `/v1/chat/completions` 返回 200、中文内容与 [DONE]；模型客户端自动化测试使用真实回环 HTTP，GUI 测试使用可控制回复夹具。最终 Release 窗口向真实第三方模型发起请求尚未验收。
- exe SHA-256：`70032ae6e297c455615068040dc4f46ba34e3a6ed4fea67d630e5aa859c2b8a6`。

完整测试、分析及构建日志位于交付目录 verification 下。最终发布 ZIP 和独立 Flutter 源码 ZIP 由 scripts/package.ps1 生成，SHA256SUMS.txt 记录压缩包校验和。已实际解压源码 ZIP 至独立目录，`flutter pub get --offline`、`flutter analyze --no-pub`（5.7 秒）和 `flutter build windows --release --no-pub`（36.2 秒）全部通过，证明源码包可独立构建。

## 已知兼容边界与未验证项

- 本版完成主要学习流程的原生界面和本地运行，不是上游全部 API 与业务的一比一重写；完整映射见 MIGRATION.md。
- 实际第三方模型的教学质量、远程 HTTPS、真实服务 API Key、语音/麦克风、OAuth、Docker 沙箱、MCP/Skills 执行、第三方渠道、多人权限与同步均未作端到端验收，其中多项尚未移植。
- PDF/OCR、扫描件和音视频正文提取尚未实现；简答为关键词规则评分；日程用于规划，不执行后台 Agent 任务。
- ZIP 导入按上游格式制作测试包验证，未使用用户的真实工作区数据。上传原附件保存在 imports 源 ZIP，桌面资料正文来自 file_text_chunks，未重现媒体附件或服务端数据结构。
- 未在全新 Windows 机器或多显示器物理 DPI 切换环境验证。发行包需要 VC++ 2015–2022 x64 运行库；没有开发工具的机器仍需实际启动验收。
- 应用主动生成的文件留在 LearnGraphData 内；Windows 自身的事件日志、Prefetch、显卡驱动缓存由系统管理。

本轮没有创建 Git 提交、推送远程仓库或发布 GitHub Release。
