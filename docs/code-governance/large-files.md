# 大文件与职责切分

基线按物理行：超过 500 行 256 个，超过 1,000 行 98 个，超过 2,000 行 33 个。完整清单是本地 `tmp/architecture-governance-20261205/inventory.tsv`；分桶包含测试和 CSS。新增模块的理由应是可独立理解、测试和维护的职责，不以分桶数量做目标。

- **Chat 入口**：`backend/app/services/chat.py`（19,134）负责会话、提交幂等、工具编排、事件事务、恢复、重试；`frontend/src/features/chat/chat-pages.tsx`（12,848）负责路由、流、草稿、工具面板和输入。优先切纯投影或稳定领域合同；数据库事务、React Ref、事件游标和挂载归属应保持不动，直到可独立做故障恢复验证。
- **Agent 与运行时**：`agent_runtime.py`（9,057）、`mcp_skills.py`（5,363）、`sandbox.py`（5,117）、`openai.py`（2,231）、`providers/factory.py`（2,185）、`im_channels.py`（2,214）。先厘清执行、供应商能力、运行结果与进程所有者；避免拆散取消、授权和持久任务。
- **设置及管理**：`provider-pages.tsx`（5,527）、`management.py`（4,910）、`extension-pages.tsx`（2,101）。已从 Provider 页面分出模型投影，剩余弹窗可按连接表单、能力编辑、余额管理划分。连接草稿及 React Query 的工作区缓存应维持原拥有者。
- **图谱与工作区**：`graph-pages.tsx`（4,211）、`workspace-shell.tsx`（4,058）、`workbench-layout.ts`（2,104）、`knowledge-graph.tsx`（2,024）。图谱页面可优先分离书架与节点检查器；布局算法文件先按纯规则和性能基线评估。隔离 ReactFlow 实例、图谱相机和打开的会话标签页。
- **持久化与学习**：`models.py`（3,946）、`memory.py`（3,742）、`reflections.py`（3,562）、`memory_enhancement.py`（3,005）、`workflow.py`（2,641）、`database.py`（2,386）、`practice.py`（2,236）、`goals.py`（2,096）。可先切确定的值转换；领域模型迁移和任务事务为单独批准项。
- **媒体、动画与呈现**：`index.css`（8,786）、`voice-session-controller.tsx`（2,849）、`resource-pages.tsx`（2,708）、`living_agent_runtime.py`（2,600）、`message-part-renderer.tsx`（2,511）、`voice/embedded_bot.py`（2,236）、`reflections-page.tsx`（2,166）、`api/routers/chat.py`（2,131）、`components.py`（2,057）、`voice/journal.py`（2,034）。先按样式所有权或静态显示边界归并；保持 CSS 级联、Motion React、Canvas/rAF、ReactFlow、CSS 动画、语音传输和事件持久化的独立生命周期。
