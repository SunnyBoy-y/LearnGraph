# 聊天首段正文与数据库开销（2026-12-30）

## 怎样定位一次慢请求

1. 在前端发送一条消息。浏览器控制台执行 `performance.getEntriesByName('learngraph:chat:commit').at(-1)?.detail`。只看首段正文到达时，把 `commit` 换成 `text`。`traceId` 对应 `X-Chat-Trace`。`validated`、`sessionStart`、`sessionReady`、`dispatch1`、`event1`、`text`、`commit` 是距本次提交的毫秒数；已有会话没有创建阶段。`commit` 是 React 提交，不能代替浏览器绘制时间。
2. 在后端 INFO 日志搜索 `chat_latency` 和同一个 `trace_id`。`operation` 区分 `session`、`stream`、`retry`。每个 HTTP 请求从零开始计时；断线时可能先看到 HTTP 结束，随后才有同一请求的 worker 最终记录。统计时按请求去重。
3. `marks_ms` 中依次检查 `admitted`、`auth_ready`、`preflight_done`、`worker_start`、`worker_ready`、`provider_start`、`first_reasoning_delta`、`first_text_delta`、`sse_encoded`、`sse_published`。推理、空事件和保活不计入首段普通文本。`duration_ms` 记录历史、Skill、工具、提示构建和预算等阶段累计耗时，存在嵌套，不能直接相加。
4. `requests_ms` 最多记录 16 次适配器 HTTP 请求。检查 TCP、TLS、请求体发送完成、响应头、`first_body_chunk`（HTTPX 提供的首段响应字节）及 `first_line`。已有连接可能没有建连事件。请求发送完到首段正文仍包含网络、代理、供应商排队、推理和协议处理；单靠客户端不能拆分供应商内部时间。

诊断日志不记录正文、请求头、模型返回值或会话路径。聊天检索追踪复用有界后台队列；饱和时标记 `trace_queue_full`。

## 运行策略

- 沙箱提示异步刷新，工具执行时仍校验授权和就绪状态。会话读取、创建、预检和实际生成按需装配服务。官方 Skill 初装或清单变化时同步变化的包；授权每轮从数据库读取。内置文件按发布进程缓存，原地换包需显式刷新或重启。
- HTTPX 客户端按配置和身份隔离、独占借用、清理后归还；进程最多保留 32 个空闲客户端，空闲期限 30 秒。分块传输或 HTTP/2 收到结束标记后不为复用而等待额外网络数据。
- 事件保留任务按批清理过期终态消息的热表及归档回放记录，保留可恢复消息和权威正文。默认保留 90 天；删除后 SQLite 可以复用空页，文件不会因此立刻缩小。本次没有对运行库执行清理或压缩。
- SQLite 用量聚合按已提交的物理连接视图缓存。任一连接写入会导致保守失效，不在已有写事务中复用。每连接最多 8 份、每份最多 128 KiB；写入后的首次查询仍需聚合。资料库列表与统计独立，正式分页入口的统计复用 30 秒。历史重放只取最新版本，按模型身份选择续写状态，复用经前缀校验的摘要和现有 Token 预算。

## 隔离验证

- 文件型 SQLite、13,720 条不同金额及用量：首次 713.5 ms，9 次新 ORM 会话复用同一物理连接的中位数 0.328 ms，新增一条后重算 332.0 ms。共 2 次聚合，校验金额、组件和 Token。不能直接对比其他机器或其他夹具的历史耗时。
