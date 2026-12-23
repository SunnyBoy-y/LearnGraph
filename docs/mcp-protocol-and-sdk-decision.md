# MCP协议兼容与SDK选型决策

## 定位与核心结论

- **状态**：已采纳（2026-12-23）
- **决策**：LearnGraph继续维护自研MCP JSON-RPC 2.0协议层，**暂不迁移到官方`mcp`Python SDK**；但以官方MCP规范为兼容目标，通过独立隔离的官方SDK对端测试持续校验互操作性。
- **范围**：`backend/pyproject.toml`与`frontend/package.json`均不直接依赖`mcp`/`fastmcp`或`@modelcontextprotocol/sdk`。`frontend/package-lock.json`中出现的`@modelcontextprotocol/sdk`属于传递依赖，源码未引入。

## 官方协议兼容现状

### MCP Client（连接外部MCP服务）

| 传输方式 | 实现位置 | 协议版本与特性 |
|---|---|---|
| `streamable_http` | [mcp_http.py](../backend/app/providers/remote/mcp_http.py)、[mcp_metadata.py](../backend/app/providers/mcp_metadata.py) | 支持`2026-07-28`无状态`server/discover`与`Mcp-Method`/`Mcp-Name`/`Mcp-Param-*`路由头（`x-mcp-header`）；兼容`2025-11-25`、`2025-06-18`、`2025-03-26`的`initialize`与`Mcp-Session-Id`会话流 |
| `legacy_http_sse` | [mcp_sse.py](../backend/app/providers/remote/mcp_sse.py) | 兼容`2024-11-05`HTTP+SSE协议，校验消息端点与SSE流同源 |
| `stdio`（隔离沙箱） | [mcp_stdio.py](../backend/app/providers/remote/mcp_stdio.py)、[mcp_session.py](../backend/sandbox/mcp_session.py) | 换行分隔JSON-RPC 2.0，支持`2026-07-28`与`2025-11-25`/`2025-06-18`/`2025-03-26`；默认关闭，需启用沙箱并配置固定摘要镜像 |
| `stdio`（桌面原生） | [desktop_mcp.py](../backend/app/services/desktop_mcp.py)、[desktop_mcp_worker.py](../backend/app/services/desktop_mcp_worker.py)、[mcp_session.py](../backend/sandbox/mcp_session.py) | 与隔离沙箱共用`mcp_session.py`协议实现，仅限活跃桌面端所有者使用 |

注：[mcp_skills.py](../backend/app/services/mcp_skills.py)负责统一分发上述适配器。可选的遗留宿主机桥接服务[mcp_companion.py](../backend/app/services/mcp_companion.py)使用自定义`{launch_id, message}`信封暴露`/rpc`，不属于标准Streamable HTTP端点，不应作为标准MCP URL注册。

### 内置MCP Server（暴露给ACP Agent）

- 路由：`POST /api/v1/acp/mcp`（[acp.py](../backend/app/api/routers/acp.py)）
- 实现：[internal_mcp.py](../backend/app/services/acp/internal_mcp.py)
- 鉴权：Scoped Bearer Token，每次请求均重新校验用户、工作区、会话与Agent配置状态。
- 支持方法：`initialize`（`2025-03-26`）、`server/discover`（返回`supportedVersions: ["2025-03-26"]`）、`ping`、`tools/list`、`tools/call`，以及`notifications/*`返回`202`。
- 当前边界：单POST返回JSON响应，暂不推送SSE流，也不向客户端发起反向请求。

### ACP桥接透传

[mcp_bridge.py](../backend/app/services/acp/mcp_bridge.py)在创建ACP会话时，按Agent声明的`mcpCapabilities`透传已启用外部MCP配置，同时支持`http`/`streamable_http`/`streamable-http`与已审批的`stdio`服务。

## 为什么不迁移到官方SDK

### 1. 可替代代码占比低

统计仓库19个核心MCP相关文件共9,992行，官方SDK仅能替代其中约1,074行纯协议与分发逻辑，占比不足11%（即使把`internal_mcp.py`整文件计入也约16%）：

| 层级 | 文件 | 行数 | 迁移后能否删除 |
|---|---|---|---|
| HTTP/SSE客户端传输 | `mcp_http.py`、`mcp_sse.py`、`mcp_metadata.py` | 684 | 可替换，但需重写传输层与安全适配 |
| Stdio协议会话 | `mcp_session.py` | 240 | 不建议替换 |
| 内置MCP Server | `internal_mcp.py` | 646 | 仅`handle_mcp_http_request`约150行协议分发可替换 |
| 业务、授权、安全与隔离 | `mcp_skills.py`、`mcp_oauth.py`、`mcp_discovery.py`、`mcp_network.py`、`desktop_mcp.py`、`mcp_stdio.py`、`mcp_companion*.py`等 | ~8,422 | 不可替换 |

### 2. HTTP依赖栈冲突

比对`backend/uv.lock`与PyPI `mcp==2.4.1`元数据：

- 兼容项：`python>=3.11`、`anyio`（`4.14.1`）、`pydantic`（`2.13.4`）、`starlette`（`1.3.1`）。
- 冲突项：`mcp 2.4.1`强制依赖`httpx2>=2.10.0`（底层`httpcore2==2.18.1`、`truststore>=0.10`），而当前后端使用`httpx 0.28.1`（底层`httpcore 1.0.9`；当前`starlette 1.3.1`的`TestClient`也已提示`httpx`弃用，后续主栈升级`httpx2`后再重新评估）。
- [mcp_network.py](../backend/app/providers/mcp_network.py)中的`PinnedMCPTransport`直接替换了`httpcore.SyncBackend`，无法直接注入`mcp 2.x`的`httpx2`客户端，必须基于`httpcore2`异步Backend重写（或退而锁定仍依赖`httpx`的`mcp 1.x`）。
- 额外传递依赖：`mcp 2.4.1`还会引入`mcp-types`、`opentelemetry-api`、`pyjwt[crypto]`、`sse-starlette`以及Windows平台的`pywin32`。

### 3. 同步与异步架构错位

[mcp.py](../backend/app/providers/ports/mcp.py)定义的`MCPTransportPort`与`MCPAndSkillService`核心调用链均为同步模型，深度耦合同步SQLAlchemy `Session`与桌面端审批锁；而官方`mcp`SDK为纯异步（`anyio`/`asyncio`）。在同步端口外层强行包裹事件循环桥接，会增加嵌套循环、超时取消与资源泄漏风险。

### 4. 关键安全不变量需保持

现有自研传输层已固化多项生产级安全约束，迁移后仍需逐项重建并回归：

- 连接期DNS解析与IP钉扎，防止Check/Use阶段的DNS重绑定攻击（`PinnedMCPBackend`）。
- 封禁云元数据地址（`169.254.169.254`、`100.100.100.200`、`192.0.0.192`、`fd00:ec2::254`）。
- 按部署模式控制回环与内网访问，仅放行显式配置的Host Bridge网关。
- 禁用重定向与环境变量代理（`follow_redirects=False`、`trust_env=False`）。
- 强制单次会话总超时与响应字节上限，限制分页数量与总条目数。
- 当服务端返回非`complete`的`resultType`时拒绝自动重放交互。
- 仅保留JSON-RPC错误码与结构化数据，丢弃第三方错误文本，并对返回结果做凭据回显脱敏（[mcp_result.py](../backend/app/services/mcp_result.py)）。

### 5. 隔离环境零依赖约束

[mcp_session.py](../backend/sandbox/mcp_session.py)仅依赖Python标准库，同时运行在离线Docker沙箱（`runner.py`）和桌面原生worker（`desktop_mcp_worker.py`）中。将官方SDK及其传递依赖打包进沙箱与桌面worker会明显增大镜像体积、扩大攻击面并拖慢启动。

## 互操作验证策略

仓库通过[test_mcp_sdk.py](../backend/tests/api/test_mcp_sdk.py)提供隔离的官方SDK双向互操作验证，避免污染主项目依赖，并已接入`.github/workflows/ci.yml`的`Backend`任务：

- 本地运行：`LEARNGRAPH_TEST_MCP_SDK=1 PYTHONUTF8=1 uv run pytest tests/api/test_mcp_sdk.py -v`（Windows PowerShell：`Set-Location backend; $env:PYTHONUTF8=1; $env:LEARNGRAPH_TEST_MCP_SDK="1"; uv run --no-sync pytest tests/api/test_mcp_sdk.py -v`）。
- 覆盖矩阵：

| 方向 | 传输/端点 | 官方SDK对端 | 验证内容 |
|---|---|---|---|
| LearnGraph Client → 官方Server | `streamable_http`（`/mcp`） | `mcp==1.30.0`（`FastMCP`） | 鉴权头传递、工具发现与调用（`2025-11-25`） |
| LearnGraph Client → 官方Server | `legacy_http_sse`（`/sse`） | `mcp==1.30.0`（`FastMCP`） | 鉴权头传递、工具发现与调用（`2024-11-05`兼容通道） |
| LearnGraph Client → 官方Server | `streamable_http`（`/mcp`，JSON/SSE双模式） | `mcp==2.4.1`（`MCPServer`） | `2026-07-28`无状态`server/discover`、无`Mcp-Session-Id`、`Mcp-Method`/`Mcp-Name`/`Mcp-Param-Region`（含中文换行编码） |
| LearnGraph Client → 官方Server | `stdio`（`mcp_session.py`） | `mcp==1.30.0`、`mcp==2.4.1` | 换行分隔JSON-RPC发现与调用（`2025-11-25`、`2026-07-28`） |
| 官方Client → LearnGraph Server | `POST /api/v1/acp/mcp` | `mcp==1.30.0`、`mcp==2.4.1` | Bearer Token鉴权、协议协商（`2025-03-26`）、`tools/list`与`tools/call`（`lg_session_set_title`持久化） |

## 迁移条件

后续评估迁移时，须先满足全部前置硬门槛，再按模块判定是否触发局部迁移。

### 前置硬门槛

任一条件未满足时，暂缓迁移：

1. **HTTP栈与SSRF边界对齐**：仓库主栈升级至`httpx2`/`httpcore2`（或选定仍兼容`httpx 0.28`的官方SDK分支），并验证连接期DNS钉扎、云元数据封禁、禁重定向/禁代理均可无损实现。
2. **异步边界就绪**：待迁移模块已处于原生`async`调用链，无需在同步`MCPTransportPort`与同步SQLAlchemy `Session`外层包裹异步桥接。
3. **安全不变量回归齐全**：总超时、严格响应字节上限、非`complete`结果拒绝自动重放、丢弃第三方错误文本与凭据脱敏均具备对等自动化测试。

### 按模块的触发条件

| 模块 | 当前实现 | 触发局部迁移的条件 | 目标形态 |
|---|---|---|---|
| 内置MCP Server（`POST /api/v1/acp/mcp`） | `internal_mcp.py` | 需要提供SSE流式响应、实时进度/变更通知或双向交互（Sampling/Elicitation）；或需支持Resources/Prompts/Completions等多类能力，协议分发显著扩张 | 仅替换协议分发与响应编码层（可用官方SDK或仅引入`mcp-types`），保留Token校验、实时权限复核与工具执行器 |
| HTTP/SSE Client（`streamable_http`、`legacy_http_sse`） | `mcp_http.py`、`mcp_sse.py` | 产品确定接入Tasks长任务、Elicitation用户输入、Sampling回调或双向订阅；或连续出现≥2个由自研协议解析/状态机导致的真实第三方互操作缺陷，维护成本高于重写；或`MCPAndSkillService`因性能/并发立项全链路异步化 | 仅替换协议客户端，仍注入定制`PinnedMCPTransport`与响应安全校验 |
| Stdio协议会话 | `mcp_session.py` | 原则上不迁移；仅当离线沙箱与桌面worker同时放弃纯标准库零依赖约束，且stdio明确需要官方SDK独有的双向会话能力时重新评估 | 保持独立进程隔离与最小依赖面 |

### 不构成迁移理由的情况

- 仅因官方SDK发布新版本，但当前所需协议版本与字段仍可通过`test_mcp_sdk.py`兼容验证。
- 仅需修复个别协议细节（如请求头校验、错误码或分页边界），直接在现有实现上补齐并加测试成本更低。
- 试图通过迁移显著缩减MCP整体代码量（约84%以上为权限、审计、OAuth与沙箱隔离逻辑，不受SDK影响）。
