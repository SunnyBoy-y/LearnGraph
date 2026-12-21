# LearnGraph 桌面版 ACP 接入设计方案

## 1. 定位与范围

本文档定义 LearnGraph 桌面版（Windows/macOS 单机）接入 **Agent Client Protocol（ACP）** 的完整技术方案。

- **架构角色**：LearnGraph 作为 **ACP Client**，以 Zed 编辑器风格的独立 ACP 会话线程承载外部 Agent；首期以本机 `agy acp --stdio`（Antigravity ACP Server 1.6.1）作为首选联调服务端，同时协议层保持对任意标准 ACP Agent 的通用兼容。
- **范围边界**：首期仅覆盖 Windows/macOS 桌面单机环境，Docker 自托管版暂不纳入首期实现，但保持传输层与桥接层抽象隔离，便于后续演进。
- **安全基线**：沿用 LearnGraph 现有 MCP“注册与启动审批分离”模型，未审批命令严禁拉起；凭证与环境变量通过 `mcp_secret_store` 加密存储，接口绝不回显明文。

## 2. 本机 `agy` 实测协议基线

已对本机 `~\AppData\Local\agy\bin\agy.EXE`（版本 `1.6.1`）执行只读 `initialize` 与 `session/new` 握手探测，确认以下能力基线：

| 协议能力字段 | 实测值 | 设计影响 |
| --- | --- | --- |
| `protocolVersion` | `1` | 按 JSON-RPC 2.0 newline-delimited stdio 握手 |
| `agentCapabilities.mcpCapabilities` | `{"http": true}` | LearnGraph 内置 MCP 直接走本地 Streamable HTTP 注入，无需额外 stdio 转发桥 |
| `agentCapabilities.loadSession` | `true` | 支持会话断点恢复 |
| `agentCapabilities.promptCapabilities` | `image: true`, `audio: true`, `embeddedContext: true` | 支持多模态内容块与上下文引用 |
| `agentCapabilities.sessionCapabilities` | `load`, `resume`, `fork`, `close`, `list`, `additionalDirectories` | 支持恢复、分叉与多目录挂载 |
| `_meta.antigravity.systemPrompt.append` | `true` | 支持在会话中追加学习图谱节点与阶段提示词 |
| `session/new` 动态控件 | `models`、`modes`（`default`/`accept-edits`/`plan`）、`configOptions`（`model`/`thought_level`/`mode`） | 前端输入框底部可直接绑定动态切换器 |
| 初始化与流式通知 | `available_commands_update`、`usage_update` | 可驱动 `/` 命令补全菜单与上下文用量进度条 |
| `authMethods` | `oauth-personal`、`gemini-api-key`、`agent-platform` | 桌面版默认复用本机 `agy` 登录态，未登录时引导 `agy acp --login` |

## 3. 系统拓扑与安全边界

```text
LearnGraph 前端（Zed 风格 ACP 会话面板）
  │  SSE 流式事件 + REST 控制（提问/取消/审批/切模式）
  ▼
LearnGraph 桌面后端（FastAPI + DesktopBoundary）
  ├── ACP Client 运行时（backend/app/services/acp/）
  │     ├── 双向 JSON-RPC 2.0 over stdio ──► agy.exe acp --stdio
  │     ├── fs/* 回调       ──► desktop_code_files.py（项目根目录防穿越校验）
  │     ├── terminal/* 回调 ──► desktop_coding.py（持久进程监督器）
  │     └── permission 回调 ──► SSE 下发审批条 ◄── 用户点击决策
  │
  └── LearnGraph 内置 MCP Server（/api/v1/acp/mcp，Streamable HTTP）
        ▲  由 session/new 通过 mcpServers 自动注入（Scoped Token 鉴权）
        └── 复用 agent_runtime.py（图谱/节点/证据/记忆/笔记/资料/交互卡片）
```

### 3.1 `DesktopBoundary` 放行策略（阶段 3）

`desktop/host/desktop_host.py` 中的 `DesktopBoundary` 默认校验 WebView 专属 Cookie。外部子进程 `agy acp` 调用 `/api/v1/acp/mcp` 时不携带浏览器 Cookie，因此阶段 3 将增加精确放行规则：

- 仅对 `/api/v1/acp/mcp` 路径生效；
- `Host` 必须严格匹配当前桌面宿主 `authority`；
- 必须携带有效、短生命周期、内存态、绑定单一 `(workspace_id, chat_session_id, actor_id)` 的 Scoped Bearer Token；
- 会话关闭或应用退出即失效，其余全部路径维持原有 Cookie 隔离不变。

### 3.2 数据库并发约束

- 长耗时 `session/prompt` RPC 及 `session/request_permission` 用户审批等待期间，**不得持有活跃的 SQLAlchemy 事务/连接**，避免拖死 SQLite 写入锁。
- 统一采用“短事务写入初始记录 → 释放连接 → 异步流式/等待 → 新开短事务落盘终态”的事务模式。

### 3.3 进程生命周期托管

- 启动 ACP 子进程统一使用 `asyncio.create_subprocess_exec`，Windows 下设置 `CREATE_NO_WINDOW` 避免弹窗闪烁，环境变量基于最小白名单叠加解密后的自定义变量并强制 `PYTHONUTF8=1`。
- 后端 `lifespan` 关闭阶段统一调用 `await acp_supervisor().shutdown_all()`，确保优雅关闭 `stdin` 后超时强杀，防止孤儿进程残留。

## 4. 数据模型与迁移（`v1.33.0`）

新增模型文件 `backend/app/domain/acp_models.py`，并在 `v1.33.0` 迁移中幂等创建以下两张表：

### 4.1 `acp_agents`（`ACPAgentConfig`）

唯一约束：`(workspace_id, agent_key)`。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `String(36)` | 主键 |
| `workspace_id` | `String(64)` | 工作区隔离键 |
| `agent_key` | `String(80)` | 工作区内唯一标识（如 `agy`） |
| `display_name` | `String(160)` | 展示名称 |
| `transport` | `String(32)` | 默认 `"stdio"` |
| `command` | `JSON` | 启动可执行文件列表（如 `["agy"]`） |
| `args` | `JSON` | 启动参数列表（如 `["acp", "--stdio"]`） |
| `env_ciphertext` | `Text?` | 加密后的环境变量 JSON（复用 `mcp_secret_store`） |
| `default_cwd` | `String(1024)?` | 默认工作目录 |
| `enabled` | `Boolean` | 是否启用，默认 `True` |
| `inject_learngraph_mcp` | `Boolean` | 是否自动注入内置 LearnGraph MCP，默认 `True` |
| `passthrough_external_mcp` | `Boolean` | 是否透传已授权外部 MCP，默认 `False` |
| `launch_status` | `String(40)` | `unapproved` / `approved` / `revoked`，修改命令或参数自动重置为 `unapproved` |
| `launch_spec_hash` | `String(64)?` | `command + args` 的 SHA-256 摘要 |
| `launch_approved_by` | `String(64)?` | 审批人 ID |
| `launch_approved_at` | `DateTime?` | 审批时间 |
| `capabilities_json` | `JSON` | 缓存最近一次 `initialize` 的 `agentInfo`/`agentCapabilities`/`authMethods` |
| `last_error` | `Text?` | 最近一次探测或连接错误 |
| `last_probed_at` | `DateTime?` | 最近一次探测时间 |

### 4.2 `acp_session_bindings`（`ACPSessionBinding`）

唯一约束：`(workspace_id, chat_session_id)`。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `String(36)` | 主键 |
| `workspace_id` | `String(64)` | 工作区隔离键 |
| `chat_session_id` | `String(36)` | 外键 `chat_sessions.id`（CASCADE） |
| `acp_agent_id` | `String(36)` | 外键 `acp_agents.id`（CASCADE） |
| `external_session_id` | `String(160)` | ACP 服务端返回的 `sessionId` |
| `cwd` | `String(1024)` | 当前会话绑定的项目工作目录 |
| `current_mode` | `String(80)?` | 当前权限模式（如 `default`、`accept-edits`、`plan`） |
| `current_model` | `String(160)?` | 当前模型 ID |
| `modes_json` | `JSON` | 可用模式元数据 |
| `models_json` | `JSON` | 可用模型元数据 |
| `config_options_json` | `JSON` | 动态 `configOptions` 列表 |
| `available_commands_json` | `JSON` | `available_commands_update` 推送的斜杠命令列表 |
| `usage_json` | `JSON` | 上下文用量 `{used, size}` |
| `status` | `String(32)` | 默认 `"active"` |

## 5. 后端模块划分（`backend/app/services/acp/`）

每个文件严格控制在 600 行以内：

- `protocol.py`：协议常量、`initialize`/`session/*` 参数构造函数、`compute_launch_spec_hash`、`detect_local_acp_agents` 本机预设探测。
- `transport.py`：`StdioACPTransport` 双向 newline-delimited JSON-RPC 2.0 引擎（Client 请求、Agent 反向 Request 分派、单行写锁、stderr 环形缓冲、大行读取限制 `4 MiB`、优雅关闭与强杀）。
- `event_mapper.py`：`ACPTurnEventMapper` 将 `session/update` 实时转译为 LearnGraph `MessagePart` 与 SSE 事件，并复用 `stream_safe_event_payload` 做大小裁剪。
- `registry.py`：`ACPAgentRegistryService` 负责配置 CRUD、环境变量加解密、启动命令哈希校验、审批/撤回与审计落盘。
- `supervisor.py`：`ACPSessionSupervisor` 维护活跃传输池、探测、会话绑定/恢复、并发安全流式 `prompt` 与 `cancel`、动态配置更新与 `shutdown_all`。
- `client_bridge.py`（阶段 2）：处理 `fs/read_text_file`、`fs/write_text_file`、`terminal/*` 反向请求并路由到桌面原生工具。
- `permission_gate.py`（阶段 2）：管理挂起的 `session/request_permission` 等待表与会话级授权策略。
- `internal_mcp.py`（阶段 3）：Streamable HTTP 内置 MCP Server（`/api/v1/acp/mcp`）与 Scoped Token 管理。
- `mcp_bridge.py`（阶段 3）：组装注入给 `session/new` 的 `mcpServers`（内置 + 显式允许透传的外部 MCP）。

## 6. 内置 MCP 工具清单与外部 MCP 透传策略

### 6.1 LearnGraph 内置 MCP 首期暴露范围

1. **学习图谱与证据**：读取当前图谱与节点详情、提交图谱变更提案、写入节点学习证据。
2. **长期记忆**：检索与写入当前工作区学习记忆。
3. **学习笔记**：读取、检索与创建/更新学习笔记。
4. **资料与论文检索**：检索会话上传资料与文献库。
5. **交互式画布**：暴露 `canvas_emit_trusted_component`，调用时同步往当前会话 SSE 流发射原生卡片部件（测验、代码训练器、指标卡等）。

### 6.2 刻意排除项

文件读写、本地 Shell、持久进程与沙箱执行工具**不放进内置 MCP**，统一由 ACP 原生 `fs/*` 与 `terminal/*` 回调承接，避免与 `agy` 内置工具重复冲突。

### 6.3 外部 MCP 透传策略

- 仅当 `agent.passthrough_external_mcp=True` 时读取当前工作区 `enabled=True` 且已授权的外部 `MCPServer`；
- 按 ACP 服务端 `mcpCapabilities` 过滤传输类型（`agy` 支持 `http` 与必选 `stdio`）；
- 解密后的 Headers 与 OAuth Token 仅在内存态传入 `session/new`，严禁写入日志或返回前端。

## 7. REST/SSE 接口契约与事件映射

### 7.1 REST 端点（`/api/v1/acp/*`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/v1/acp/agents` | 列出工作区 ACP Agent（不回显明文 `env`，仅返回 `env_keys`） |
| `POST` | `/api/v1/acp/agents` | 创建 ACP Agent 配置（默认 `unapproved`） |
| `POST` | `/api/v1/acp/agents/detect-local` | 探测本机可用 ACP CLI（如 `agy`） |
| `GET` | `/api/v1/acp/agents/{agent_id}` | 获取单个 ACP Agent 详情 |
| `PATCH` | `/api/v1/acp/agents/{agent_id}` | 更新配置（改命令/参数自动重置审批状态） |
| `DELETE` | `/api/v1/acp/agents/{agent_id}` | 删除配置并断开相关活跃进程 |
| `POST` | `/api/v1/acp/agents/{agent_id}/approve` | 审批启动命令（写审计日志） |
| `POST` | `/api/v1/acp/agents/{agent_id}/revoke` | 撤回审批并关闭活跃连接（写审计日志） |
| `POST` | `/api/v1/acp/agents/{agent_id}/probe` | 发起 `initialize` 探测并缓存能力快照 |
| `GET` | `/api/v1/acp/sessions/{session_id}` | 获取当前会话 ACP 绑定状态与动态元数据 |
| `POST` | `/api/v1/acp/sessions/{session_id}/attach` | 绑定/恢复会话（调用 `session/new` 或 `session/load`） |
| `POST` | `/api/v1/acp/sessions/{session_id}/prompt` | 发送 Prompt，返回 `text/event-stream` SSE 流 |
| `POST` | `/api/v1/acp/sessions/{session_id}/cancel` | 发送 `session/cancel` 中止当前生成 |
| `PATCH` | `/api/v1/acp/sessions/{session_id}/config` | 调用 `session/set_mode` 或 `session/set_config_option` |
| `POST` | `/api/v1/acp/sessions/{session_id}/permissions/{request_id}` | 提交权限审批决策（阶段 2） |
| `POST` | `/api/v1/acp/mcp` | 内置 Streamable HTTP MCP 入口（阶段 3） |

### 7.2 `session/update` 到 `MessagePart` 映射表

| ACP `sessionUpdate` | LearnGraph `MessagePart.type` / SSE 事件 | 说明 |
| --- | --- | --- |
| `agent_message_chunk` | `text`（`content_delta`） | 连续文本合并到同一 `text` part |
| `agent_thought_chunk` | `reasoning_content`（`content_delta`） | 连续思考合并到同一 `reasoning_content` part |
| `plan` | `agent_step` | 更新有序任务计划清单 `entries` |
| `tool_call` / `tool_call_update` | `tool_call` | 按 `toolCallId` 幂等合并状态、Diff 与输出，并裁剪体积 |
| `available_commands_update` | `acp.session_meta` | 更新绑定 `available_commands_json` |
| `usage_update` | `acp.session_meta` | 更新绑定 `usage_json` |
| `current_mode_update` | `acp.session_meta` | 更新绑定 `current_mode` |
| `config_option_update` | `acp.session_meta` | 更新绑定 `config_options_json` |

## 8. 前端统一模型交互规范

- **默认浅色主题**，无多余说明文字与交互提示词。
- **模型配置入口**：在“模型与服务 → 服务连接 → 模型 → ACP 接入”中探测本机代理、审批/撤回命令、获取真实模型列表，并配置 MCP 注入策略；工具与扩展不再重复提供 ACP 入口。
- **统一模型选择**：主会话和侧边会话共用现有模型选择器，将 API 模型与各 ACP 代理提供的模型分组展示。不增加会话引擎切换器，选择模型后自动建立或解绑 ACP 连接。
- **真实模型目录**：通过 GET /api/v1/acp/agents/{agent_id}/models 按需探测并缓存，普通列表读取不会自动启动代理；未获取模型时明确显示“代理默认模型”。
- **ACP 专属选项**：工作目录、运行模式、思考深度及上下文用量放入模型菜单；模型选择成功后才同步显示，失败时显示错误并保留实际绑定。
- **草稿保留**：文字和长粘贴合并进入持久化消息；当前未支持的文件、表情、绘图请求明确拦截并保留草稿，不静默清除。
- **输入框补全与引用**：`/` 动态加载 `available_commands_update`；`@` 引用项目文件、图谱节点与资料。
- **消息流增强**：`tool_call` 卡片支持 Diff 与终端输出折叠视图；行内权限审批条承接 `session/request_permission`。

## 9. 分阶段实施、验证与端到端测试计划

| 阶段 | 核心交付 | 验证标准 |
| --- | --- | --- |
| **阶段 1** | 文档沉淀、数据模型与 `v1.33.0` 迁移、双向 JSON-RPC 传输、`event_mapper`、`registry`、`supervisor`、`/api/v1/acp/*` 基础路由 | 单元+API 测试全绿；迁移测试通过；本机 `agy acp --stdio` 真实 `initialize`+`session/new`+干净关闭联调通过 |
| **阶段 2** | `client_bridge.py`（`fs/*`、`terminal/*`）、`permission_gate.py` 与权限决策接口 | 反向读写/终端/审批挂起唤醒单测与集成测试通过，审批等待不阻塞 SQLite |
| **阶段 3** | `internal_mcp.py`（`/api/v1/acp/mcp`）、`DesktopBoundary` Scoped Token 放行、`mcp_bridge.py` | 实测 `agy` 在会话中通过 HTTP MCP 调用 LearnGraph 图谱/记忆/笔记/卡片工具，外部无 Token 请求被拒 |
| **阶段 4** | 前端设置页、Zed 风格会话控制条、`/` 菜单、Diff 与权限审批条 | 前端构建与单测通过，桌面端完整端到端联调验收 |

## 10. 真机联调后的优化项

- **内置MCP补齐只读 `lg_graph_list`**：允许外部 ACP Agent 在未知 `graph_id` 时按权限与关键词列出当前工作区图谱及节点数，再衔接 `lg_graph_read`。
- **服务/子进程重启自动恢复**：`stream_prompt` 与 `update_session_config` 通过 `ensure_session_ready` 检测当前连接是否持有活跃 `external_session_id`；若缺失则按需重建 Scoped MCP Token 并自动 `session/load`（失败回退 `session/new`），正常热路径零额外DB开销。
- **默认 `cwd` 启发式**：后端从仓库 `backend/` 子目录启动且未指定项目目录时，默认回退至仓库根目录。
- **`tool_call` 结构化渲染**：`event_mapper.py` 补全 `tool_name` 与摘要文本；前端 `ACPToolContent` 在展开工具卡片时渲染 `locations`、统一 `diff` 预览与 `terminal` 输出。
- **前端 ACP 会话体验**：绑定期间跳过无关内置模型降级及推荐问题请求，保留统一模型选择入口。停止后将消息与未完成内容落为终态；选择 API 模型时持久解绑 ACP，重新进入页面不会恢复旧绑定。
- **权限与连接回收**：撤销、删除、禁用、启动配置变更及解绑会话时回收对应 MCP 凭证；接收 MCP 请求时复核实时授权。解绑单一会话不终止同代理的其他会话。

### 本地交互预览

开发服务启动后打开 /scripts/fixtures/acp-integration.html。预览复用实际设置页、模型选择器、会话 Hook、权限审批与工具结果组件，数据仅保存在预览中，不启动真实代理或修改用户资料。
