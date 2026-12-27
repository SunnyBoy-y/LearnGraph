# 常用路径性能修复与验收

本次对应性能审计列出的八项问题。以下数据来自 Windows 本机合成数据、隔离函数和自有 PostgreSQL 测试容器，不是生产 P95、真实模型吞吐或桌面安装包验收。

## 改动范围

| 路径 | 修复 |
| --- | --- |
| 上传与分片合并 | 文件打开、分片读取、哈希及写入、MinIO 发布、数据库收尾和目录清理移出事件循环；保持流式处理与原上传大小、校验和、去重规则。 |
| 消息分页 | 先解析分支祖先与锚点元数据，SQL 按时间和 ID 游标读取当前窗口；只加载 limit + 1 条消息实体，计数不加载正文。保留回复分支、编辑分支及继承游标语义。 |
| 文件统计与首页 | COUNT/SUM 和资源 ACL 在 SQL 中计算；首页待办的全部父级权限条件在 LIMIT 前执行，避免逐个鉴权和先加载全部候选。 |
| 资料库 | 新增 GET /files/library/page，服务端筛选、排序、分页与统计；只补充当前页的文件关联。保留目录、预览、跨页选择和显式全选；会话资料选择器按需续页。输入法提交后再应用搜索，远程检索使用 250ms 防抖。 |
| 浏览器查询缓存 | 在序列化前检测过大数据，限制遍历和总序列化工作量；复用不可变数据的尺寸检查。实时聊天覆盖层不再触发持久化计时器。保持账户、工作区和敏感键隔离。 |
| 后台队列 | 将文档、媒体、记忆和聊天派发分离；聊天派发预留有界并发，同一会话继续经过队首、幂等提交、容量准入及租约令牌校验。 |
| 对话问题导航 | 监听绑定只依赖问题 ID；滚动及尺寸事件按帧合并，卸载时取消待执行测量，不随每批流式 token 重绑监听。 |
| 同名文件 | 一次查询已占用的编号名称集合，在内存中寻找空位；保留长文件名缩短规则和内容身份检查。 |

旧文件列表数组接口保留兼容；资料库正式入口已切到分页接口。只有用户显式选择全部筛选结果时才逐页取得完整选择，并支持取消及过滤作用域变化保护。

聊天派发消费者由 LEARNGRAPH_DURABLE_QUEUE_DISPATCH_CONCURRENCY 配置，默认 2，允许 1–8；其他任务通道各一个消费者，目标任务通道保持独立。未增加 API 进程或解除数据库写入顺序控制。

## 隔离复测

| 场景 | 审计时 | 修复后 |
| --- | --- | --- |
| 1,200 条历史，请求最新 20 条 | 加载 500 条完整消息 | 加载 21 条实体，返回 20 条 |
| 同一会话，翻到较早的 20 条 | 加载 1,121 条完整消息 | 加载 21 条实体，返回 20 条 |
| 1,000 个文件的容量统计 | 1,001 条 SQL | 1 条聚合 SQL |
| 1,000 个文件的资料库首屏 | 全量取得后前端切片 | 加载、返回当前页 20 条文件实体，统计单独聚合 |
| 500 个已占用编号 | 编号函数执行 502 条 SQL | 编号函数执行 3 条 SQL |
| 30 个约 2 MiB 的大缓存项 | 完整序列化约 60 MiB，再丢弃超限项 | 不序列化这些超限项；本轮仅序列化 75 字符的缓存信封 |
| 64/128 MiB 分片合并 | 整段调用期间事件循环心跳为 0 | 两种大小合并期间均有持续心跳 |

缓存微基准运行于 Node，未计入真实浏览器 localStorage I/O。上传微基准不计入真实数据库收尾；数据库收尾离开事件循环另有线程断言。MinIO 使用 SDK 替身验证线程与字节，未连接真实对象存储。耗时受冷启动和其他本机检查影响，因此不将这些样本换算成线上加速比例。

本机原始结果保存在忽略目录 artifacts/performance-remediation/backend-metrics.json 和 cache-metrics.json。

## 回归与 CI

- 后端相关范围：175 项通过；补充验证论文导入、权限及共享文件等上传调用方：116 项通过。不是一次后端全量运行。
- 自有 PostgreSQL 18 容器：写锁五种顺序/并发组合，以及实际分页、自然编号排序、ACL、递归目录与时间/ID 游标查询，共 7 项通过。资源由带所有权校验的夹具创建并清理。
- 前端全量：401 个文件、2,905 项通过。随后资料库的选择器续页、取消及批量操作细节通过相关 34 项复测；不把两轮合称为一次最终源码全量运行。
- TypeScript、前端 lint、生产构建、与 CI 同版本的 actionlint、740 个 Python 源文件语法和差异空白检查通过。lint 和延迟加载大块产物仍有警告。
- PostgreSQL CI 检查已加入新的查询集成测试。没有据此声称远端 CI 已执行。

普通上传仍按内容去重。原文件来源测试中的两个不同来源上传改用不同夹具字节，继续断言来源和索引状态；没有改变去重行为来满足旧夹具。

复现核心回归：

~~~powershell
cd backend
.\.venv\Scripts\python.exe -m pytest tests/unit/test_performance_paths.py tests/unit/test_task_reliability.py tests/api/test_file_browser_http.py -q
$env:LEARNGRAPH_TEST_CHAT_GOAL_POSTGRES = "1"
.\.venv\Scripts\python.exe -m pytest tests/integration/test_postgresql_writer_scopes.py tests/integration/test_performance_queries_postgresql.py -q
cd ../frontend
npx vitest run src/features/resources/file-library.test.tsx src/lib/query-persistence.test.ts src/features/chat/conversation-question-tracker.test.ts --maxWorkers=2
npm run typecheck
npm run build
~~~

本次未部署到运行中的服务，未重建 Windows/macOS 安装包，也没有将 Windows 源码与 Web 验证视为任一 macOS 架构的原生验收。
