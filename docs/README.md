# LearnGraph · GitHub Pages

- [产品首页](index.html) · [英文首页](index.html?lang=en) · [文档中心](guide.html) · [English guide](guide.html?lang=en)
- `site/` 存放首页和阅读器样式、Three.js 书本与知识图谱（`book.js`）、静态预览图、Geist 字体和产品截图。旧版首页的章节链接会跳转到 `guide.html`。
- 可直接打开 `index.html`，或从仓库根目录运行 `python -m http.server 8080 --bind 127.0.0.1 --directory docs`。GitHub Actions 直接发布 `docs/`，无需安装依赖或构建。

公开站点：<https://sunnyboy-y.github.io/LearnGraph/>

该站点覆盖截至 2026 年 12 月 6 日的主分支代码（`7990571`）。对应的发布版本为 v0.7。主分支章节会随代码更新。

## 内容

- 分批构建课程图谱、绑定原文、审核发布与节点带学
- 对话分支与引用、右侧工作台标签、资料库和文件阅读上下文
- 微信、飞书与渠道中心、长程与定时任务、论文检索与 Android 客户端
- Docker 部署、数据库与数据卷备份、应用内更新
- 系统架构与 FastAPI 应用网关
- Provider Port / Adapter 边界、能力快照与按供应商门控（Qwen 原生搜索通道、DashScope ASR）
- Agent Runtime、渐进式披露与原子工具模型
- Docker 沙箱、Agent Workspace、Egress 审批制出网、热容器池与预构建镜像
- 外部来源可信获取：图片 URL 安全下载/净化、GitHub commit 固定快照、不可变来源凭据与无网沙箱注入
- 事件溯源记忆系统：事件存储、投影、混合检索、Context Builder 动态装配与防注入
- 产物与分享：Artifact 不可变版本、分享令牌、软删除与卡片索引
- 可信组件与交互式子应用：服务器持有模板、CSP 锁死、postMessage 数据通道、interaction contract
- Message / SSE 持久化、批量落库、心跳与断线恢复理念
- 媒体输入管线：音频、视频、图片和全文文档的能力路由、解析、缓存与证据边界
- 全双工语音 Agent：能力包、后台直接受理、练习判分、Evidence 关联、画布文件交付与实际播放状态
- 安全、代码地图、扩展与验收规范

页面包含无需后端的交互预览：媒体输入管线与能力渐进式披露。所有动画均支持 `prefers-reduced-motion`，不加载外部脚本、字体或图片。

维护入口：[系统架构](learngraph-architecture.html) · [模块依赖](code-governance/dependency-map.md)。

知识图谱：[侧栏导航](graph-sidebar-navigation.md) · [图谱导入与导出](graph-import-export.md)。

## Full-duplex Voice Agent

全双工通话的实时识别使用 DashScope。播报可选择火山引擎云端 TTS，或在支持的浏览器使用系统语音或本地 Kokoro。浏览器合成无需火山引擎 TTS 密钥，仍需配置实时识别与对话模型。详见[浏览器语音合成说明](voice/browser-tts.md)。

语音前台 Tutor 只负责实时对话和任务受理；复杂 Agent 工作进入持久化 SubAgent 任务。服务端通过
`GET /api/v1/voice/capabilities` 返回每个能力包的 `available`、`required_permission`、
`blocked_by` 和 `reason`，前端不自行推断 Provider 或沙箱是否可用。

当前能力包包括：

- `research`：搜索、网页抓取和来源整理；
- `learning_read`：图谱、掌握度、复习项和学习行动读取；
- `practice_prepare`：创建持久化练习题并返回 `exercise_id`；
- `learning_evidence`：记录待审核学习证据；
- `graph_proposal`、`artifact_create`、`workspace_task`：后台直接受理，仍受服务端 capability、权限和沙箱隔离约束；结果显示在当前对话画布。

练习的语音闭环为：

```text
voice_practice_create
  -> Exercise
  -> submit_voice_exercise_answer
  -> ExerciseService.submit_answer
  -> AnswerRecord + Evidence + Mastery/LearningState
```

后台结果交付状态以输出传输下游的账本为准：

```text
claimed -> enqueued -> speaking -> played
                           \\-> interrupted
```

云端 TTS 以 `VoiceLedgerRelay` 的服务端音频输出为确认依据；浏览器 TTS 则通过客户端播放回执确认完成。两者记录的 `played` 均不代表用户实际听到声音。用户插话会把结果保留为可重新交付状态。

当前验收边界：跨进程 WebRTC 恢复仍需要部署侧的粘性路由和实际多 worker/真实媒体连接验证；ASR、TTS、浏览器 WebRTC 与 Android 真机链路尚未作为仓库静态检查的结论。能力可用性接口只读取已启用的模型、工具、权限和沙箱配置，不会触发模型或外部网络调用。

## Sandbox Network Security Model

普通代码沙箱的底层默认仍是 `network_mode="none"`。当部署启用审查版出网时，每个
沙箱只加入一个按沙箱创建的内部网络，该网络唯一的可达对端是强制 HTTP CONNECT 代理；
代理在连接时重新解析并分类目标，不信任之前解析过的 DNS 结果。外部内容由 Broker 写到
宿主侧不可变 artifact/workspace，而不是把公网路由交给代码沙箱。

代理同时支持 HTTPS `CONNECT` 和有界的 HTTP `GET` / `HEAD`；后者只转发安全请求头，
不转发上传 body、Cookie 或 `Proxy-Authorization`。每个 policy revision 还有请求数、
总字节和并发预算，超限返回 `429` 并写审计。

任务级能力由服务端从角色和工具集合计算，客户端只能缩小、不能提升：

| 能力 | 代码沙箱公网路由 | 允许的 Broker / 工具 |
| --- | --- | --- |
| `OFFLINE` | 无 | 本地文件、Shell、数据和构建工具 |
| `FETCH` | 无 | 受审查的搜索、网页抓取和公共文件下载 |
| `BROWSER` | 无 | 独立固定 Browser runner，仍走同一 CONNECT 策略 |
| `RESTRICTED_EGRESS` | 仅沙箱 → 强制代理 | 明确审查过的 Git 等原生网络工具 |

模型选择结果会随任务持久化为 `network_policy`；不兼容当前能力的工具不会注册到模型中，
而不是只依靠 prompt 禁止。未知新增工具默认要求 `RESTRICTED_EGRESS`。

### Fetch / Download 数据流

```text
Agent 工具调用
  -> 服务端 exact-host 授权
  -> Host Fetch / Acquisition Broker
  -> 解析全部 A / AAAA 并逐项校验
  -> 只连接已校验的公网 IP
  -> 每个 redirect 重新校验 scheme / host / DNS / IP
  -> 网页抓取仅 HTTP 80 / HTTPS 443；文件下载仍仅 HTTPS 443
  -> 响应大小、超时、redirect 数、请求与字节配额
  -> 安全文件名 / 可选扫描器接口 / SHA-256
  -> 写入 session workspace
  -> 离线 Sandbox 读取文件
```

公共文件下载只接受无凭据的 HTTPS 443 URL，逐主机审批，解析并清洗 `Content-Disposition`，
阻止路径穿越和危险设备名，拒绝用不同内容覆盖已有路径。未配置恶意文件扫描器时，
receipt 会诚实记录 `not_configured`，不会伪造“已杀毒”。

### 明确边界

- Sandbox 没有 public IP、published port、SSH、RDP、任意 TCP forward 或 SOCKS 出口。
- `curl` / `wget` 只有在受限 Egress 容器中且 exact-host 已审批时才可能成功；不具备任意公网能力。
- 普通 `OFFLINE` / `FETCH` 沙箱不能通过 socket、代理环境变量绕过，因为网络层没有对应路由。
- 地址分类同时覆盖 IPv4、IPv6 和 IPv4-mapped IPv6，并用 `is_global` 作为最终 fail-closed 门禁。
- 宿主 Secret、Provider key、MCP credential 和 Docker daemon socket 不进入普通沙箱环境。
- Browser 当前是隔离固定 runner 内的 Chromium fallback；通用的 Browser Broker 和多租户 Browser Worker 属于 Phase 2。
- Package egress、认证 Preview Gateway、Malware Scanner 和 gVisor/Kata/Firecracker 属于后续 Phase。

### 迁移与兼容

- 旧任务没有 `network_policy` 时，按角色与工具重新派生，保持原有安全默认。
- 旧 policy 文件没有 `capability` 时按 `RESTRICTED_EGRESS` 解析。
- 客户端字段只是意图提示，服务器永不因它开启 Docker NAT、host network 或公网入口。
- 多租户部署应额外配置 `LEARNGRAPH_SANDBOX_DENY_CIDRS` 覆盖 Pod、Service、VPC、数据库、Redis、队列和内部 API 网段。

回归覆盖位于 `backend/tests/unit/test_agent_execution_profiles.py`、`backend/tests/unit/test_external_acquisition.py`、
`backend/tests/security/test_sandbox_network_capabilities.py`、`backend/tests/security/test_agent_egress_policy.py` 和
`backend/tests/security/test_sandbox_network_hardening.py`、
`backend/tests/unit/test_fetch_egress_refresh_and_fake_ip.py`。

## 本地预览

在仓库根目录运行：

```powershell
python -m http.server 4173 --directory docs
```

然后打开 `http://127.0.0.1:4173/`。

## GitHub Pages

`.github/workflows/deploy-developer-docs.yml` 会在 `main` 分支中的
`docs/` 发生变化时，把该目录作为独立 GitHub Pages Artifact 发布。

仓库首次启用时，需要在 GitHub 的 **Settings → Pages → Build and deployment**
中将 Source 设为 **GitHub Actions**。之后可以通过推送触发部署，也可以在
Actions 页面手动运行 `Deploy developer docs`。

`backend/docs/` 由根目录 `.gitignore` 排除；`docs/` 本身是已跟踪并发布到 GitHub Pages 的开发者文档目录。
