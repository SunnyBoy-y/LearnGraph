# 子代理运行器实现说明

## 位置与结构

- **执行器**：`backend/app/services/sandbox_agent_executor.py`
  - 正常服务路径转入 `managed_agent_session.py` 的 `execute_managed_session`，复用普通 `ChatService` 的模型、工具、消息、计费和授权。
  - 显式注入 provider / sandbox service / tool runtime 的兼容与测试路径不代表普通子会话的全部能力。
- **调度**：`backend/app/services/sandbox_scheduler.py`
  - `SandboxSchedulerService._execute_job` 新增 `kind=="subagent"` 分支 → `_execute_subagent`；
  - `_execute_subagent`：chat/user/workspace 配额检查 → 置 RUNNING → 调执行器 → 更新任务与产物 → 写终态事件；
  - `append_agent_event(db, task, event_type, payload)`：写 `sandbox_agent_events`（(task_id, seq) 幂等）并推进 `task.event_seq`。
- **持久化**：`backend/app/domain/models.py`
  - `SandboxAgentTask`：任务身份 + 冻结 spec_json + 最新状态 + deliverables_json + attempts_json 历史；
  - `SandboxAgentEvent`：生命周期事件流（UI/SSE/审计）。
- **提交**：`backend/app/services/sandbox_toolkit.py`
  - `toolkit_subagent`：创建 task、调度作业与普通 Agent 子会话，持久化后立即返回，不等待执行完成；
  - `toolkit_subagent_status/_wait/_cancel/_retry`：查 task + job，返回快照/事件。
- **兼容**：`backend/app/services/sandbox_subagent.py` 保留 v1 进程内 Registry 仅供旧任务查询兜底（不再新增 v1 任务）。

## 执行语义

子代理是持久化的普通 Agent 子会话，不是只拥有离线工具的旧嵌套循环。父代理应传入准确的文件 ID、来源和必要事实，不能假设父会话历史或全部输入文件已自动重放。

主代理先创建当前独立的子任务再等待，才能利用调度线程池；逐个创建并立即等完会把可并行任务变成串行。主代理负责统一口径、处理依赖和最终验收。

## 关键约束

1. **权限**：普通 Agent 的工作区授权、路径检查和父联网路由是真实安全边界；`tools` / `write_set` 是任务偏好，不扩大或隔离父权限。子代理不能嵌套委派。
2. **取消**：`SandboxSchedulerService.cancel_job` 置 `cancel_requested`；执行器每轮起点检查 → CANCELLED。阻塞中的 provider 流不可硬中断（协作式取消，adapter 能力受限时等待流返回）。
3. **预算**：当前持久化委派不使用旧的每任务 token、费用、轮数或墙钟上限，仍受共享 API 预算、授权、取消及系统执行约束。
4. **配额**：调度器检查 chat/user/workspace 的实际执行容量；排队时等待已有任务，不重复创建。
5. **重试**：`toolkit_subagent_retry` 用新 idempotency key 提交新 job，attempts_json 追加历史。
6. **交付**：执行完成不等于内容可信。主代理核查来源是否支持结论、文件是否可访问，以及覆盖范围与验证结果；不能把非空回复当作所有产物已经验收。

## 事件类型

`created` `queued` `started` `progress` `tool_call` `finalizing` `succeeded` `partial` `failed` `timed_out` `cancelled` `retry_scheduled`（预留 `checkpoint` `takeover_required` `claimed_by_parent` `delivered` 供 P3 使用）。

## 生产依赖与限制

- 并发受实际部署的线程池与配额约束，不由模型自行分配资源。
- wait 工具在 chat 主循环内联分片执行（≤5s/片），不占单 worker Agent 工具执行器；模型按 `retry_after_ms` 再次调用。
- 排查卡住的任务时同时核对 task、latest job、子会话和事件时间，不只看任务卡状态。恢复能力取决于实际部署版本，有疑点时保留已有产物并报告，不重复派发。
