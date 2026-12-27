# 性能与冗余清理记录

## 实现范围

- 直接 Shiki 依赖与 Streamdown 支持范围对齐到 3.23.x，锁文件由两套 Shiki 变为一套。构建会阻止重复高亮依赖，以及 Monaco/PPT 再次进入入口静态依赖。
- 删除无正式调用链的 use-stick-to-bottom 和旧布局专用 elkjs；将类型依赖 ai 与构建用 shadcn 移到开发依赖。保留字体、动画和 BlockNote/Mantine 的真实依赖。
- 图谱 QA 入口 frontend/workbench-graph-qa.html 改用正式 KnowledgeGraph，不再维护第二套画布。
- 退役旧图谱实现、布局/动画/存储、专属样式和旧测试，以及独立学习包画布、旧会话文件列表、旧语音任务条、旧分享浮层、MiddleEllipsis。共退役 15 个文件，原文件合计约 6,107 行；该数字包含旧测试，不是运行时代码净减少量。
- 删除 48 条独立学习包画布样式，保留节点页仍使用的共享学习样式及当前消息 ID 样式。
- UI/Magic Card 共用有界 JSON 词法解析器，各自保留预览政策、24/16 层嵌套限制与原字节上限。
- 普通/重试聊天共用可回放的工具完成更新；ACP 两条路径共用 MCP 构建器。保留短会话、权限与取消后的结果前缀。

## 退役后的覆盖对应

| 旧实现 | 当前入口与覆盖 |
| --- | --- |
| WorkbenchGraph、旧布局、ELK、旧动画 | KnowledgeGraph、knowledge-graph-layout；graph-regressions、knowledge-graph-layout 与新增 knowledge-graph-fixtures 测试 |
| 旧图谱验收数据 | 移入 src/test/fixtures/graph-layout.ts；7/20/50/100 节点、断开节点和环输入由正式布局验收 |
| 独立学习包画布 | 聊天节点学习及 retired-learning-redirect 覆盖；learning-regressions 的格式校验继续保留 |
| 旧会话文件列表 | 当前会话文件 rail、预览、排序与归档预览覆盖继续保留 |
| 旧语音任务条、分享浮层 | 当前 voice task 场景、NativeActions 与 PendingShareConsumer 路径继续保留 |

清理对应已经退出正式调用链的实现，正式功能断言继续执行。

## 技能源包刷新

源目录只解析一次，去掉两个实际相同的目录候选。扫描只进入允许的子目录，并剪枝缓存、依赖和隐藏目录。文件版本使用完整文件系统元数据，兼容 Windows 目录项缓存缺少文件 ID 的情况；读取后仍检查文件是否在加载途中变化。

版本未变化时复用物化内容和哈希。新增、删除、同长度修改、同时间戳文件替换均有覆盖。保留原来的两秒刷新可见性，不缓存工作区安装行或授权记录。

同一进程交错比较 Git 基线与当前实现，核对了 21 个包、137 个文件的内容及内容哈希。一轮本机微基准的中位耗时为 57.78 ms → 29.87 ms，约减少 48.3%。这是源包刷新成本，不是模型首字或整轮对话耗时。

仓库根目录复现；提交之后应把基线改成清理前的提交：

~~~powershell
.\backend\.venv\Scripts\python.exe backend/scripts/benchmark_official_sources.py --baseline-ref HEAD --output artifacts/performance-cleanup/source-cache-benchmark.json
~~~

## PostgreSQL 写入顺序

未声明作用域的任务和全局操作仍获取全局排他 advisory lock。ACL 验证后的资源操作及聊天工厂可声明单一工作区：先获取全局共享屏障，再获取工作区排他锁。

不同工作区可并行，同一工作区保留事务顺序，全局任务仍与两者协调。已经写入的事务不能切换工作区，保存点回滚不会解除这一限制。会话提交后绑定可恢复到新连接，不会泄漏到其他池会话；普通读取不获取写锁。

自有 PostgreSQL 18 容器已验证不同工作区、相同工作区、全局→工作区、工作区→全局、全局→全局五种组合。测试使用随机本机端口、所有权标记及独立容器/卷/网络，结束后清理。CI 已加入对应检查。

~~~powershell
docker pull postgres:18-alpine
cd backend
$env:LEARNGRAPH_TEST_CHAT_GOAL_POSTGRES = "1"
.\.venv\Scripts\python.exe -m pytest tests/integration/test_postgresql_writer_scopes.py -q
~~~

同一工作区与未声明作用域的后台写入仍会排序；本次锁验证不代表生产容量或真实模型负载验收。

## 可复核的构建清理

默认只规划超过七天未写入的已识别 UI 构建。应用时再次核对路径、版本、Git 跟踪状态与进程引用；拒绝链接、源码/安装包/配置/证据目录及不确定的活动预览服务器。先原子移动所有目标，移动失败会在删除前恢复。

只移除可再生 assets、code-trainer、fluent-emoji。剩余入口、输入 JSON、封面、预览和标记整体归档，避免打包器误选缺少资源的旧入口。

~~~powershell
.\backend\.venv\Scripts\python.exe scripts/cleanup_build_artifacts.py --plan artifacts/performance-cleanup/build-cleanup-plan.json
.\backend\.venv\Scripts\python.exe scripts/cleanup_build_artifacts.py --apply artifacts/performance-cleanup/build-cleanup-plan.json
~~~

本次处理 9 个旧构建、40,181 个可再生文件，逻辑体积合计 1,231,802,551 字节；物理释放量可能受硬链接影响。保留了 69 个不满足条件的目录。结果及归档位置记录在 artifacts/performance-cleanup/build-cleanup-plan.result.json。

## 检查中一并修复的问题

- 普通上传继续按内容去重。新原文导入在可信缓存未命中时使用独立元数据身份，避免把普通引用当成原文、或复活已删除记录；并修复普通上传竞争分支错误复用已删除身份的问题。
- 服务装配测试补上数据库作用域边界替身，并保留/增加作用域接线断言；锁语义由真实 Session 及 PostgreSQL 实库检查。
- 专家工具 artifact_publish_card 的测试与按需激活策略对齐，仍验证可检索和显式激活。
- 工作文件恢复测试补齐可写代理文件接口，继续断言已有实时修改不被覆盖。
- 版本恢复测试隔离无关环境变量；复杂 Markdown 真实渲染用例使用明确的十秒执行预算，所有输出断言保留。

## 证据与验证边界

- 依赖树只剩 Shiki 3.23.0；语言和 Oniguruma 示例产物各保留一份。
- 生产构建、类型检查、前端 lint、工作流 actionlint 及 PostgreSQL 实库检查已运行。
- 代码预览深浅色、桌面/窄屏、Python/TSX/JSON/普通文本，以及当前图谱组件的六个合成场景，浏览器无未捕获异常。
- 当前生产包登录页未提前请求 Monaco/PPT；Monaco 创建编辑器与 PPT 模块按需加载通过。
- artifacts/performance-cleanup/browser 为合成夹具验收。代码预览 before 图片是既有夹具的旧纯文本界面复现，不作为 Shiki 版本变化的性能基线。
- 本轮没有发布或重建 Docker/Windows/macOS 安装包，没有把源码或 Web 验证称为任一 macOS 架构的原生验收。

最终检查数量以本轮日志与交付说明为准，不据此声称远端 CI 已通过。

### 本轮检查记录

| 检查 | 已取得的结果 |
| --- | --- |
| 前端全量首轮 | 400 个文件：399 通过；2,898 项通过、1 项真实渲染用例执行超时 |
| 前端复测 | 单例执行预算明确为十秒，保留所有内容断言；相关 12 项通过，包含新增纯文本围栏不启动高亮器的检查 |
| 后端单测全量首轮 | 3,359 通过、15 失败、17 个条件跳过 |
| 后端修正后复测 | 206 项相关回归全部通过，覆盖全部已知失败、新作用域/缓存/解析器/清理边界与新增文件身份检查 |
| API、权限、迁移相关范围 | 首轮 100 通过、1 个旧工具目录断言失败、11 个条件跳过；该断言的修正包含于上述复测 |
| PostgreSQL 实库 | 五种顺序/并发组合全部通过，自有容器等资源已清理 |
| 浏览器 | 四种代码主题/尺寸组合及语言切换、六种当前图谱合成场景、实际生产包登录与按需加载检查通过 |
| 静态检查 | TypeScript、前端 lint、工作流 actionlint、741 个 Python 文件语法、Git hygiene 与差异空白检查通过 |

以上是全量首轮加针对性复测记录，没有把它们描述为一次重新执行全量后的全绿结果。前端仍有既有 lint 与延迟加载大块产物警告。
