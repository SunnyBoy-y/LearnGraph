# Harness 修复记录（2026-12-25）

## 范围与运行状态

本次针对 Docker 会话审计归纳的 18 项问题修改源码。保留了工作区原有修改；未提交、未推送，也未替换正在运行的应用容器。生产数据库未用于 pytest，未批量删除历史文件、接受或重放外发动作。

媒体处理对最终用户透明：原文件保留，视频在需要适配接口时使用 constrained VBR/CRF；音频采用 FLAC/PCM 无损编码，已压缩且可接受的音频采用包复制分段，不降低声道数或采样率。浮点或高位深 PCM 使用可保真的 WAV 路径。处理过程不新增压缩提示或额外确认步骤。

## 逐项落点

| 原问题 | 修复落点 | 行为与边界 |
|---|---|---|
| 1. 读后仍不能编辑 | tool_run_state.py、chat.py | 隔离 worker 共享运行级文件观察版本；编辑继续验证真实文件版本。不同运行保持隔离。 |
| 2. 文件未索引、批量搜索整体失败 | document_harness.py、document_harness_tools.py | 幂等创建索引任务并返回 processing/coverage=none；已就绪文件可参与部分检索，明确未覆盖文件；失败任务返回恢复路径。 |
| 3. 保留工作区数量限制混同磁盘配额 | config.py、sandbox.py | 默认取消固定会话数量上限，继续执行磁盘/并发/TTL 规则；显式数量限制返回 quota_kind、used、limit。 |
| 4. 确认发送被错误拒绝 | im_tools.py | 识别“确认发送微信”等明确表达；继续保护否定、引用、草稿和渠道范围。测试不实际发送消息。 |
| 5. 附件复制及改名重复存储 | files.py、stored-attachment.ts、chat-pages.tsx | 站内原文件 URL 转为已授权 file_id；工作区内相同内容可复用已有记录；满配额时已有内容复用不增加上传占用。历史重复记录不自动删除。 |
| 6. 子代理卡片永久 queued/streaming | task_part_projection.py、sandbox_scheduler.py、chat.py | 任务终态同步到部件和消息快照；读取与父回答结束时校准状态；父版本已结束时同事务追加幂等 part.replaced 回放事件。 |
| 7. 音频转录失败链 | media_preparation.py、remote/transcription.py、ASR 调用入口 | 按大小/时长处理并分段，合并原时间轴；兼容网关的 Qwen ASR 走正确接口，去掉无效空 system 消息；计算 Base64 后限额；失败片段可恢复，缓存片段不重复计量。 |
| 8. ORM 跨线程访问及错误误分类 | chat_service_factory.py、chat_provider_errors.py | worker 工厂提前绑定普通身份标识，避免闭包访问过期请求 ORM；数据库错误单独分类，不标成供应商失败。 |
| 9. 大结果指引与字段结构不符 | tool_results.py、agent_tool_schemas/sandbox.py | 返回真实字段，支持 JSON Pointer 和兼容点路径；字段错误给出有效选择；继续使用不透明分页游标。 |
| 10. 技能脚本参数试错 | skill_script_contracts.py、skill_sandbox_run.py | 在 Docker 执行前以惰性 AST 读取原脚本 argparse 声明，校验真实选项；不导入执行脚本。桌面 owner 进程读取边界保持不变。 |
| 11. 声明依赖与实际环境不符 | sandbox/Dockerfile、environment-manifest.json | 补齐 Poppler、WMF 工具和 libatomic1；候选镜像安装 Python Playwright 并验证驱动及实际非 root 浏览器渲染。 |
| 12. Schema/参数可用性 | stream_ui.py、mcp_skills.py、document_harness_tools.py | 明确 SVG 的 aspect_ratio/fit 约束、文档搜索作用域；接受数学上为整数的 JSON 数值读取预算；保持非法输入校验。 |
| 13. 文件 ID/路径混用 | agent_runtime.py、tool_results.py | 错误中返回资源种类、合适的下一工具与参数；相对路径、绝对路径和 URL 分开处理，不扩大访问范围。 |
| 14. 工作文件被恢复成只读 | sandbox.py | inputs 保持输入权限；恢复 work/output 时使用执行用户可写的文件写入接口，已有 live 工作文件仍优先保留。 |
| 15. 按共同根因收敛失败 | chat.py | 除原有同参数保护外，已知鉴权/模型/接口配置错误按本轮依赖识别；更换文件不会无效重试，明确更换模型可恢复。单文件损坏或一般 HTTP 400 不会禁用其他音频。 |
| 16. 基础工具定义偏重 | runtime_tool_catalog.py | 更多专用扫描、摘要、表格和部分学习/记忆工具按需发现与激活；保留基础读文件、富输出、IM 能力集合。 |
| 17. 历史预算阻断交付 | 现有 execution_control/context_budget 策略与回归测试 | 确认旧累计预算已停用，本次不恢复固定 150 万 token 拦截；保留动态上下文/输出计算和交付回归。 |
| 18. Token 正常但请求体超限 | request_budget.py、remote/openai.py、chat.py | 在实际发送边界计数 UTF-8 JSON 字节，使用可配置供应商限额；视频先适配剩余媒体容量；错误明确来自字节预检。 |

另外补齐了英文 last 90 days 等时间查询，避免已观察到的参数表达再次失败。

## 验证证据

- Windows 后端跨模块回归：321 项通过，另有 13 个子测试通过。随后补充的边界用例单独复核。
- 桌面技能执行边界回归：27 项通过。
- 前端附件引用测试：2 项通过；TypeScript 类型检查、生产构建通过。
- 基于应用镜像的隔离 Linux worker，只读挂载修复源码，使用临时数据库与存储；38 项核心回归通过，未访问生产数据。
- 沙箱候选镜像 learngraph-sandbox:harness-20261225 已构建；非 root 浏览器渲染与截图通过，pdftoppm、wmf2gd、wmf2svg 可用。
- 实际 FFmpeg 测试验证了音频分段拼接后逐样本相同、声道和采样率不变，以及视频 VBR 大小、时长和音轨保留。
- ASR 部分失败测试验证已完成片段不会被再次提交，并且后续计量只包含本次新增调用。
- 原有工作区基线中，不属于本次修改范围的文件哈希均保持不变。

## 尚未冒充为已完成的验证

第三方真实 ASR/模型接口未在本次回归中进行计费调用；协议验证使用 MockTransport。候选镜像与挂载源码的测试结果，不代表当前常驻 Docker 应用已升级。历史重复文件保留原引用，未做破坏性回收。
