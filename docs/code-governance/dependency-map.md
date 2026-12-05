# 模块依赖与所有权

现有可视入口：[系统架构](../learngraph-architecture.html)。下列边界以当前入口和调用关系为准；本地 `tmp/architecture-governance-20261205/` 下的 `frontend-module-edges.tsv`（636 个非测试 Web TS/TSX，253 组模块边）和 `backend-module-edges.tsv`（578 个 Python 文件，43 组模块边）是静态参考，不能识别注册表和所有动态代码。

- **Web 装配**：[main](../../frontend/src/main.tsx) → [App/Router](../../frontend/src/App.tsx) → Workspace Shell 和功能路由。组件优先依赖 `components/ui`、`components/shared` 和领域 API；`components/chat`、`components/graph` 等是领域 UI。TanStack Query 保存服务端数据；[query keys](../../frontend/src/lib/query-keys.ts)拥有工作区和身份命名。共享库仅保留不依赖页面的原语。
- **Chat / Agent**：`chat-pages`、rail、文档聊天与 `components/chat` 消费 `api/sessions`；`api/client` 与 `api/sse` 处理浏览器传输。FastAPI chat 入口经 `ChatService` 到消息、SSE、工具运行和事件账本；`AgentToolRuntime` 调度 Provider、工具和 sandboxd。接口以消息 part、事件游标、任务标识为主。共享传输不得导入页面；目前 `api/client` → `selection-explanation` 是例外。
- **Graph / Resources / Learning**：Graph 工作台持有图、布局和相机；Resources 管上传、文件读写、预览和文档工作流；Learning 组合目标、路线、练习、证据和复习。由已定义的文件、节点或学习 API 互通，避免直接读取别的页面局部状态。预览 Blob 的生命周期由实际展示组件持有。
- **Voice / Living Agent**：Voice 前端 controller、原生桥及后端 `app/voice` 协调实时会话、WebSocket/WebRTC、TTS/ASR；Living Agent Runtime 独立拥有长期角色状态，SVG 和状态显示在对应功能中。跨域通过持久任务、事件、读模型组合；不合并动画或取消资源。
- **Artifacts / Workspace / Memory**：Artifacts 对外暴露产物和版本，不拥有聊天传输；Workspace 拥有项目、标签与会话路由；Memory 管事件、投影、检索与长期状态。跨域读取经稳定 ID 和领域接口；类型及缓存范围从已有合同获取。
- **服务端 / 部署**：[FastAPI 装配](../../backend/app/main.py) → [路由](../../backend/app/api/router.py) → services → repositories/domain/providers；数据库运行时和模型注册目前反向相连。`sandboxd` 独立拥有容器运行时；更新器管理安装与发布过程；Android 有 Compose、本地缓存和 WebView 兼容层。Docker Compose 与 GitHub CI 在应用外编排。

审查新依赖时先确认所有者和已有入口。允许路由层组合领域模块；通用 UI、纯工具、传输层不应引用功能页面；数据库、队列、认证状态只在已有所有者里写入。各 Motion 引擎共享适合它们的令牌与 reduced motion 约定，不共享生命周期。
