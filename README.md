# LearnGraph Desktop · Flutter Windows GUI

基于 [SunnyBoy-y/LearnGraph](https://github.com/SunnyBoy-y/LearnGraph) 重写的本地学习应用。界面全部由 Flutter 绘制，启动直接进入学习界面；图谱、练习、资料、记忆、反思与目标在本机保存。AI 功能直接调用用户配置的 OpenAI 兼容模型接口。

**平台假设：以 Windows 10/11 x64 单人便携使用为目标，所有应用数据和临时文件随 exe 所在目录一起保存。**

本次原生重写版本为 **1.0.0**。旧的 `v0.7.0-windows` 发行版是 WebView2 工作区客户端，功能和启动方式与本版不同；本地交付包以本次说明和 SHA-256 清单为准。

## 使用

将 `LearnGraph-Windows-x64.zip` **完整解压到可写目录**，双击 `learngraph.exe`。保留同目录的 `flutter_windows.dll` 和 `data/`。运行库缺失时安装 [Microsoft Visual C++ 2015–2022 x64 Runtime](https://aka.ms/vs/17/release/vc_redist.x64.exe)。

无需启动 React、FastAPI、Docker，也无需配置 LearnGraph 工作区地址或登录账号。未运行模型服务时，仍可管理图谱、手工练习、资料、记忆、反思和目标。

需要 AI 时，在「设置 → 模型服务」配置 Base URL、模型名和可选 API Key。例如 Ollama：`http://127.0.0.1:11434/v1`，模型填本机已下载模型名。点击「测试连接」和「保存」。远端 OpenAI 兼容接口也可使用，应用会直接向该地址发送对话上下文。

## 已实现

| 页面 | 原生 GUI 功能 |
| --- | --- |
| 概览 | 图谱、掌握节点、对话、正确率统计及快捷入口 |
| 知识图谱 | 新建/删除图谱、节点增删与备注、关系连线、拖动布局、掌握状态、节点对话、AI 生成图谱 |
| 学习对话 | 多会话历史、流式回复、停止生成、节点/资料/记忆上下文 |
| 练习 | 手工题目与 AI 出题、选择/简答、答案反馈、作答记录与正确率 |
| 资料库 | 系统文件选择、文本/Markdown/CSV/JSON/日志与 DOCX 正文导入、粘贴、检索、AI 摘要 |
| 记忆与反思 | 增删与检索、标签、关联知识点、AI 追问 |
| 目标与日程 | 学习分钟目标、进度、每周时间段及启用开关 |
| 设置与数据 | 模型连接测试、主题、称呼、导出/恢复、上游工作区导出 ZIP 本地导入 |

## 数据与临时文件

```text
解压目录/
  learngraph.exe
  flutter_windows.dll
  data/                       # Flutter 引擎资源，随程序分发
  LearnGraphData/              # 首次启动自动创建
    settings.json             # 模型、主题、称呼
    learngraph.json            # 桌面 JSON 数据，schema v1
    attachments/              # 导入资料的副本
    cache/tmp/                # TEMP/TMP 与临时工作目录
    exports/                  # 桌面备份
    imports/                  # 导入源包留存
```

迁移电脑时先退出程序，再复制整个程序目录。目录只读时会显示路径错误，不会转存到 AppData。每个程序目录只允许运行一个实例。API Key 保存在本机配置中，桌面导出备份会去除它；分享整个数据目录前应自行清除。

## 从源码运行与打包

```powershell
cd desktop
flutter pub get
flutter analyze
flutter test
flutter run -d windows
flutter build windows --release
```

构建环境为 Flutter **3.50.2 / Dart 3.14.2**、Visual Studio 2022 C++ 桌面工具及 Windows SDK。完整依赖、打包脚本、数据迁移与操作说明见 [桌面说明](desktop/README.md)，实际测试和未验证项见 [验证记录](desktop/VERIFICATION.md)。

## 迁移范围与兼容性

`desktop/` 是独立运行的 Flutter 应用。保留的上游 `frontend/`、`backend/`、`sandboxd/`、`mobile/` 是原项目源码，桌面进程不加载它们。原 Web 部署说明另存于 [README.web.md](README.web.md)。

桌面存储采用独立 JSON schema，**不会直接打开上游 SQLite/PostgreSQL 数据库**。支持在上游设置中导出工作区 ZIP 后，本地转换可映射的学习数据；原 ZIP 归档留存，导入界面列出未映射内容。桌面备份可以在本版之间恢复。

本版完成主要学习流程的原生界面和本地运行方式，**尚未覆盖上游全部业务能力**：实时语音、Docker 执行沙箱、Skills/MCP 工具执行、动态 HTML 子应用、论文联网研究、第三方渠道、多人工作区权限、长程 Agent 及定时自动执行未移植。每周日程用于规划，不执行后台任务。PDF/OCR 和音视频正文提取也尚未实现。详见 [功能映射与限制](desktop/MIGRATION.md)。

## 来源与许可

上游基线：`b1e1b18f45999c0820f2503287098a901d75f321`。保留原项目 [MIT License](LICENSE) 和 [第三方声明](THIRD_PARTY_NOTICES.md)。Flutter/Dart 依赖的许可由发行包 `data/flutter_assets/NOTICES.Z` 汇总。
