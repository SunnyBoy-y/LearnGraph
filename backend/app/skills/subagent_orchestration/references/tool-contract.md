# 子代理工具契约

本轮实际提供的函数 schema 是参数的最终依据。内部 HTTP 请求字段不一定是模型可调用参数。

## sandbox_subagent

启动一个持久化沙箱子代理任务（v2 走统一调度器），立即返回 `subagent_id`。

### 入参

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `prompt` | string | 是 | 自包含目标、准确输入、限制、交付与完成标准；不假定拥有完整父对话 |
| `tools` | array\<string\> | 否 | 任务工具偏好；通常省略，保留主代理已有授权能力，不构成独立安全边界 |
| `network_capability` | string | 否 | `OFFLINE` / `FETCH` / `BROWSER` / `RESTRICTED_EGRESS`；服务器只会降低能力，不授予直接沙箱联网 |
| `write_set` | array\<string\> | 否 | 输出目录偏好；避免协作覆盖仍需明确分工，实际权限由服务端决定 |

会话与运行时由宿主绑定；不要发送 schema 中没有的角色、技能、轮数、token、费用或时间参数。当前持久化委派不采用旧的每任务预算字段。

### 出参

```json
{
  "subagent_id": "sa_<uuid>",
  "task_id": "sa_<uuid>",
  "job_id": "<job id>",
  "agent_session_id": "<child conversation id>",
  "status": "queued",
  "sandbox_session_id": "..."
}
```

## sandbox_subagent_status

### 入参

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `subagent_id` | string | ✅ | |

状态快照字段以真实返回为准；事件游标通过支持它的等待接口续读。

### 出参

```json
{
  "subagent_id": "sa_...",
  "task_id": "sa_...",
  "title": "视觉样式",
  "role_key": "generic",
  "status": "queued|starting|running|finalizing|paused|succeeded|partial|failed|timed_out|cancelled|interrupted",
  "status_reason": null,
  "error_class": null,
  "error_message": null,
  "rounds": 3,
  "tool_calls": 12,
  "result": "最终答案文本（≤16k）",
  "deliverables": {"summary": "...", "artifacts": [...], "evidence": [...], "acceptance": [...]},
  "event_seq": 9,
  "events": [{"seq": 8, "event_type": "progress", "payload": {...}}],
  "latest_job_id": "..."
}
```

未知/过期 id：HTTP 404（`sandbox_subagent_not_found`）。

## sandbox_subagent_wait

等待一个或多个子代理任务达到终态或超时。

### 入参

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `subagent_ids` | array\<string\> | 是 | 实际已创建的任务 ID 列表，数量上限以本轮 schema 为准 |
| `mode` | `any` \| `all` | 否 | `all`（默认）等全部；`any` 首个变化即返回 |
| `timeout_ms` | int 1000-60000 | 否 | 本次等待上限（默认 30000；服务端按片执行） |
| `after_event_seq` | int | 否 | 增量事件游标 |

### 出参

```json
{
  "tasks": [<status 快照>...],
  "retry_after_ms": 0,
  "timed_out": false
}
```

未达终态时 `timed_out: true` + `retry_after_ms`（建议模型按此间隔再次调用，不要连续轮询）。
`timeout_ms` 是本次等待时长，不是子任务执行期限。

## sandbox_subagent_cancel

请求取消（协作文：任务确认退出后才进入 `cancelled`；取消中可能仍显示 `running`）。

### 入参：`subagent_id`

### 出参：任务快照（当前状态）

## sandbox_subagent_retry

同一任务新建 attempt 重新排队（旧 attempt 保留在历史）。

### 入参

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `subagent_id` | string | ✅ | |
| `scope` | `same` \| `scoped` | 否 | `same` 沿用原 spec；`scoped` 允许缩小 prompt |
| `prompt_override` | string | 否 | `scoped` 时的新 prompt |
| `note` | string | 否 | 重试原因（进事件审计） |

### 出参：任务快照

## 暂停与接管

本轮提供 `sandbox_subagent_control` 时可用 `pause`、`resume` 或 `takeover`。接管是否就绪以 `controller=user` 的真实返回为准，不把请求接管当成已经接管。

## 状态机

```text
queued → running → finalizing → succeeded
                       ├→ partial   （部分完成或交付不完整，可能有产物）
                       ├→ failed    （异常/空结果）
                       ├→ timed_out （执行路径报告超时）
                       └→ cancelled （确认取消）
interrupted：进程/租约丢失后恢复判定（重启场景）
```

`succeeded` 或兼容的 `completed` 表示执行完成，不代替主代理对内容和文件的验收；`partial` 时必须检查已有产物和剩余工作。
