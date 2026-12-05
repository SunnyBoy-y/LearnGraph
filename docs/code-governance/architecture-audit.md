# LearnGraph 代码治理审计

基线：2026-12-05，`main` / `d0770ba`（本地领先 `origin/main` 3 个提交）。以进入任务时的工作区为准：110 个已修改跟踪文件、22 个未跟踪文件。原有变更与期间的并行修改未纳入治理补丁。全量盘点按版本管理范围计算，不扫描依赖、缓存、运行数据或密钥。

已盘点 Web、FastAPI、Android、sandboxd、更新器、Docker 与 CI 入口；共 2,204 个源码、脚本、测试和配置文件。盘点使用行数清单、静态导入和候选搜索，再针对高风险入口验证实际调用与测试。它不证明反射、插件注册和所有线上调用的完整覆盖。[大文件](large-files.md) · [重复实现](duplication-report.md) · [模块依赖](dependency-map.md) · [路线](refactoring-roadmap.md) · [变更与验证](refactoring-changelog.md)。

- **A01 · P0，已修复 · Chat 事件恢复**：[回放消费](../../frontend/src/features/chat/chat-pages.tsx#L5171)对每个增量事件计算了一个未定义的会话变量；编译检查报 TS2552，运行时可在事件投递前抛错。改用该回放的 `streamSessionId`，再用快照游标、重复事件、正文增量、压缩和终态做回归。
- **A02 · P0，已修复 · 浏览器导出**：产物、备份、贴纸、论文、记忆、会话附件、图谱和 Chat 内容都重复创建并清理下载 URL。以已有 SVG 下载的 `finally` 生命周期为准，把相同 DOM 动作收在 [browser-download](../../frontend/src/lib/browser-download.ts)，业务继续拥有文件名、字节、原生桥策略及回收延时。
- **A03 · P1，已修复 · Provider 列表**：[设置页面](../../frontend/src/features/settings/provider-pages.tsx)原先两次解释同一持久模型结构；共享 [映射实现](../../frontend/src/features/settings/provider-model-lists.ts)，让实时发现缺席与实时发现返回两条路径使用相同的能力、启用和新增标记。保留实时列表权威性。
- **A04 · P1，已修复 · UTC 时间**：[学习状态](../../backend/app/services/learning_state.py)、[记忆分区](../../backend/app/services/memory_zones.py)和[会话检索](../../backend/app/services/session_retrieval.py)对相同数据库时间值各自实现转换。用 [normalize_utc](../../backend/app/core/datetime_utils.py)统一；保留缺值、naive UTC 与带偏移时间的处理。
- **A05 · P1，待设计 · API 客户端依赖 Chat 功能**：[客户端 401 分支](../../frontend/src/api/client.ts#L301)同步清理选区痕迹、问卷状态和查询后才清除身份。该顺序影响工作区分区和原生持久状态；先为主动退出、过期和切换建立同一行为矩阵，再考虑抽取身份生命周期所有者。
- **A06 · P1，待设计 · 进程启动与 ORM 注册**：[数据库入口](../../backend/app/core/database.py#L24)主动装载域模型，而[模型入口](../../backend/app/domain/models.py#L58)再反向导入 Base。当前应用和模型优先两种导入顺序均通过，后者可见 167 张表。备份、迁移与 `create_all` 共享元数据；拆注册边界前应冻结表集合、索引和启动副作用。
- **A07 · P1，待设计 · Web 和移动传输代码**：[Web 请求客户端](../../frontend/src/api/client.ts)、[移动客户端](../../mobile/src/api/http.ts)有接近的 HTTP/SSE 层。浏览器与原生兼容路径的身份、构建和恢复规则不同；先共享测试向量，再决定能否仅共享帧解析。
- **A08 · P2，已修复 · lint 范围**：本机生成的旧预览构建进入默认目录递归扫描，使生成包出现 `rules-of-hooks` 错误。把入口限定在 `src`、`scripts`、`e2e` 与两个 Vite 配置；保留规则。手工 QA 页面与发布产物单独验证。
- **A09 · P2，待确认 · 旧实现与样式**：[资源预览入口](../../frontend/src/components/resources/document-previewers.tsx)、[移动原生渲染器](../../frontend/src/features/native-renderer/main.tsx)和[后端路由注册](../../backend/app/api/router.py)存在动态入口。没有运行时、兼容数据和发布证据的导出、CSS 选择器或依赖暂不删除。已删除的是确认引用已替换的重复实现。
- **A10 · P1，待验证方案 · 流式引用面板**：[正文渲染器](../../frontend/src/components/chat/message-part-renderer.tsx#L1264)在静态转流式时切换 React 子树，已打开的引用弹层随之卸载；基线和最终全量都复现。不能为了保留弹层而取消恢复流的增量渲染。建议先在真实浏览器覆盖静态转流式、流式完成、段落追加与消息版本切换，再评估将弹层状态按消息和引用身份持有。

本批 UI 不增加 Effect、Observer、网络请求或状态拥有者。回放仍使用原游标、队列和取消控制；下载回收沿用原延时；Provider 规范化与 UTC 转换都在原调用点。没有做 FPS、堆内存、数据库并发或跨设备长跑对照，不能推出性能全面等价。
