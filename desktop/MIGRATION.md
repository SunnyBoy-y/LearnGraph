# 功能迁移与兼容性

本轮以“启动即用的原生 Flutter GUI，应用文件放在 exe 同级目录”为设计目标。基线为上游 `b1e1b18f45999c0820f2503287098a901d75f321`。原 Web 版采用 React 19/TypeScript、FastAPI、SQLite/PostgreSQL 和 Docker 沙箱；Windows 旧版采用 WebView2 连接同一服务，本轮已移除这一路径。

## 页面和业务映射

| 上游页面/能力 | 本地 Flutter 实现 | 兼容边界 |
| --- | --- | --- |
| home、learning-sessions、learning-report | 概览、对话列表、正确率与掌握统计 | 未重现上游完整证据报告与能力评估 |
| goals、graphs、capabilities、joint study | 目标、原生图谱画布、AI 生成、节点掌握状态、节点对话 | 无上游候选图谱多轮审核、联合学习及图谱修订历史 |
| chat、versions | 文本对话、SSE、取消、历史、记忆上下文 | 无工具调用、消息版本分支、产物交互、子 Agent |
| practice、answer、report | 本地题库、手工/AI出题、自测与结果持久化 | 简答关键词评分，无完整上游测评与错题调度 |
| sources、documents | 文本/DOCX导入、全文检索、摘要、正文对话 | 无 PDF/OCR/音视频解析、联网搜索与论文库 |
| memory、reflections | 本地记忆搜索、反思、节点关联、AI追问 | 关键词检索，无向量库和上游记忆治理事件流 |
| learning-plan、schedules | 分钟目标、每周时段及启用开关 | 日程不执行后台定时 Agent 任务 |
| general、models、data settings | 中文主题与称呼、OpenAI兼容模型、备份导入导出 | 不含服务端账户/工作区/基础设施配置 |
| auth、account、workspace、share | 单机单人本地存储 | 无账号登录、权限、多端同步和共享链接 |
| voice、channels、companion、artifacts | 尚未移植 | 无语音、第三方渠道、常驻 Agent、动态子应用 |
| tools、Skills、MCP、sandboxd | 尚未移植 | 桌面应用不执行上游工具或 Docker 沙箱任务 |

这些差异是实现状态，不应将本版描述为上游所有路由、200 多个 API 的一比一重写。原 Web/服务端源码仍在完整仓库内，桌面运行不依赖它们。

## 模型接口

桌面直接使用 OpenAI 兼容 HTTP API：

- `GET <Base URL>/models`：连接测试及模型列表。
- `POST <Base URL>/chat/completions`：标准 `model/messages/stream` 请求；SSE `data:` 事件、`[DONE]`、`delta.content` 和 `delta.reasoning_content`，并支持非流式完整响应。
- 可选 `Authorization: Bearer <API Key>`；本地模型可留空密钥。

该接口保持模型提供方协议兼容，与上游 `/api/v1/...` 业务 API 不同。未配置或未启动模型服务不会阻止本地数据管理。

## 数据设计

`learngraph.json` 的 `version: 1` 包括 `graphs`、`sessions`、`exercises`、`attempts`、`resources`、`memories`、`reflections`、`goals`、`slots`。启动时完整读取，写入使用同目录 `.tmp` 与重命名。恢复先校验完整结构，再替换；损坏数据会保留恢复副本。

优点是复制整个程序目录即可迁移，无额外数据库服务或原生插件。代价是全量 JSON 加载/写入，不适合巨大文档库、多进程写入或多用户服务。单目录单实例防止两个应用覆盖数据。

### 上游工作区导入

在上游「数据」设置导出工作区 ZIP，然后在桌面「设置 → 恢复/导入」选择。导入器读取 `learngraph.workspace-export`、`schema_version: 1.0` 的清单和数据表，在内存中映射到桌面结构；不执行源包内容，不按 ZIP 路径直接释放文件。

导入会替换当前桌面库，开始前自动导出桌面备份，原始 ZIP 保存到 `LearnGraphData/imports/`。可映射的数据由导入结果说明；未映射表和缺失字段会列为提示。上游凭据本来不在导出包中，模型密钥仍需在桌面设置。原始上传附件保留在归档 ZIP 内，不宣称已在资料页完整还原所有媒体。

- 图谱、节点、关系转换为本地画布；星级 0、1–2、3 及以上分别为待学、在学、已掌握，坐标重新网格排列。
- 会话及文本消息保留时间顺序；文本组件可合并，富组件和分支只保留在源包。
- 单选题及简答题转换至题库，字母答案/作答按选项顺序转为正文；其他题型跳过并提示。
- 资料正文按 file_text_chunks 的 ordinal 拼接；记忆读取归档中的 UTF-8 正文，反思合并各文本段落。
- 目标保留描述与截止日期；上游没有等价的累计分钟字段，分钟进度设为 0；日程和其他服务端表保留在源包。

ZIP 限额：输入 256 MiB、声明展开 512 MiB、单条目 64 MiB、20,000 条目和 200,000 条记录；暂不读取 ZIP64、分卷或加密 ZIP。导入前验证清单版本、SHA-256、大小、记录数和工作区归属。

### 桌面备份恢复

导出包含学习正文、设置与附件副本，API Key 被清空。恢复仅在服务地址相同时保持当前电脑的 API Key，避免将密钥发送至不同地址；校验版本、类型、附件名称和大小，先备份现有库；失败回滚。备份超过规定体积时，可退出程序直接复制整个 `LearnGraphData/`。

## 原生适配

Win32 runner 只负责窗口、COM、文件选择、临时目录和单实例；Dart 使用 Flutter Material 组件与 `CustomPainter` 绘制内容。没有 WebView2 Loader、页面 URL 导航或服务器自动连接。

应用数据路径由 exe 位置决定，启动工作目录改变也不会改变。引擎启动前将进程 `TEMP/TMP` 指向 `LearnGraphData/cache/tmp`，应用的写入和中间文件都留在此目录树。Windows 系统和显卡驱动产生的日志/缓存由系统管理。
