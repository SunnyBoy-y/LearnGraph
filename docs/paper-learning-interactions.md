# 论文学习交互融合记录

## 参考与取舍

2026-12-11 读取 CETPath 默认分支，基准为 `5913b42672cbf6fb182552d3c2395803d0e1a5fd`（提交日期 2026-12-07）。只阅读参考代码，未在 LearnGraph 中运行它，也未复制其源码或资产。

- [CETPath README](https://github.com/luohui1/CETPath/blob/5913b42672cbf6fb182552d3c2395803d0e1a5fd/README.md) 与 `src/pages/Papers.tsx`、`src/pages/PaperReader.tsx` 表明主要场景是英语试卷、本地 PDF 研习与练习记录，不是学术论文管理。在所检查的代码中未找到学术论文 RSS/订阅渠道模块，不能将其 `Paper` 试卷模型当成科研论文模型。
- [ExamRoom.tsx](https://github.com/luohui1/CETPath/blob/5913b42672cbf6fb182552d3c2395803d0e1a5fd/src/exam/ExamRoom.tsx) 的局部定位、按需停靠面板、保留原卷与轻量记录值得借鉴；LearnGraph 已有 PDF.js、目录、选区批注、阅读进度和文档对话，继续复用，不另建一套阅读工作台。
- 不直接移植试卷答题、查词坐标、考试计分、手写系统或 CETPath 视觉主题。论文订阅也不伪装成已经实现的参考能力。

## 第一轮：检索与正文片段

`frontend/src/features/resources/paper-panels.tsx` 保持为唯一论文搜索接入点。增加的模块仅在现有页面内呈现：

- `paper-channel-controls.tsx`：命名常用检索条件、打开、编辑、删除确认。来源依旧显式选择 OpenAlex 或 arXiv，不静默回退。
- `paper-channels.ts`：有界、版本化、本机保存的渠道，按账号和工作区隔离；校验存储输入，固定每次 8 条结果；同页多实例与跨标签通知；保存失败真实报错。渠道不含原文、域名授权或密钥。
- `paper-excerpt-reader.tsx`：搜索结果和已保存来源共用。只展示服务端已返回的片段，支持原始物理页导航、关键词过滤、原文链接和完整引用复制；不生成或改写论文内容。

没有数据库迁移、后台轮询、自动收藏、自动下载、来源删除、会话绑定或掌握度变更。删除渠道只删除检索条件，不删除已收藏的论文。已有国际化修改保持原样，新交互提供中英文文案。

## 第一轮复验

从 `frontend` 执行：

```powershell
node node_modules/vitest/vitest.mjs run src/features/resources/paper-channels.test.tsx src/features/resources/paper-excerpt-reader.test.tsx src/features/resources/paper-panels.test.tsx src/api/papers.test.ts --maxWorkers=1
npm run typecheck
npm run build
```

隔离交互预览使用真实产品组件，网络响应由明确标识的合成论文夹具提供，必须在 API 单例导入前安装。未模拟的 API 被拒绝，不接触真实账号、资料库或学术服务。

```powershell
node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5224 --strictPort
node scripts/test-paper-learning-browser.mjs
```

预览路径：`/scripts/fixtures/paper-learning.html`；`?saved` 展示已保存正文，页面上可切换深色。浏览器检查覆盖 1440 和 390 宽度、保存与刷新恢复、主动检索、编辑与删除确认、物理页跳转、片段筛选、空结果恢复、引用剪贴板和横向溢出。

`artifacts/paper-learning/` 下的 `*-before-*` 在修改产品组件前从相同夹具和视口采集；`*-after-*` 为修改后真实组件的隔离预览。它们不是真实论文数据或线上部署证据。

第一轮定向回归共 7 个测试文件、59 项通过，包含 19 项论文相关测试和 40 项既有文档阅读、文档问答与资料库回归。修改文件的 Oxlint 检查通过；全前端类型检查及生产构建通过，构建仍报告部分大体积依赖包提示。桌面、390px 手机、浅色/深色交互验证通过，页面错误与横向溢出均为 0，未发生真实 API 网络请求。另在可见预览中确认了翻页、关键词筛选和筛选清空后的定位恢复。

## 第二轮：PDF 精读与标记回访

继续检查同一参考提交中的 [SidePanel.tsx](https://github.com/luohui1/CETPath/blob/5913b42672cbf6fb182552d3c2395803d0e1a5fd/src/exam/SidePanel.tsx) 与 `ExamRoom.tsx`：笔记按物理页、页内位置整理，从笔记面板回到原卷，辅助区域按需出现、不覆盖原文。只借鉴这些行为，继续使用 LearnGraph 的 PDF.js、选区坐标和图谱关联。

- `reader-marks-panel.tsx` 同时用于完整阅读与资料库快速预览。按页、页内位置分组，支持原文/批注搜索、类型筛选、跳回原位、编辑批注及单条删除确认；完整阅读保留原有图谱关联入口。
- `reader-note-dialog.tsx` 复用现有 Dialog/Textarea，两个入口共享编辑器，原文与批注分开展示。新批注最多 4000 个字符；旧快速预览中超过该长度的批注完整保留，并允许在原长度内编辑，不截断已有内容。只有显式保存才写入，保存失败保留草稿。
- `file-workspace.tsx` 增加默认收起的阅读标记按钮。宽容器中标记与 PDF 并排，点击后保持列表便于连续回访；窄容器中作为有界折叠区，点击后收起列表归还阅读空间。两者均定位到原始页码和矩形位置。查看或编辑标记不打开 AI 对话、不切换到完整阅读，也不重建当前 PDF 实例。
- 书签改为每页开关，避免重复累积同页书签；移除书签不删除该页高亮或批注。
- `reader-marks.ts` 保持 `lg:pdf-marks:` 存储键、账号/工作区/文件隔离和既有 JSON 模型。增加同页多视图与跨标签通知，编辑时读取最新记录；保留未知附加字段。损坏记录拒绝覆盖，存储失败不假报成功，已删除批注不会因旧编辑器保存而复活。
- `file-library.css` 仅为快速预览 PDF 适配剩余高度，避免面板展开后出现外层和 PDF 两层滚动；其他文件格式不启用新增的 PDF 容器布局。

没有迁移旧批注、重置坐标、覆盖 PDF、修改来源 ACL、自动提问或自动建立图谱关系。论文渠道仍按第一轮边界工作，本轮没有将本机检索条件伪装成订阅服务。

第二轮预览路径：`/scripts/fixtures/reader-workbench.html`，`?quick` 从快速预览进入。夹具在内存中生成有文本层的合成 PDF，运行真实阅读器与选区交互；不使用真实论文或用户文件。`artifacts/reader-marks/` 的修改前后截图使用相同视口采集。

```powershell
node scripts/test-reader-marks-browser.mjs
node node_modules/vitest/vitest.mjs run src/features/resources/reader-marks.test.tsx src/features/resources/reader-marks-panel.test.tsx src/features/resources/file-workspace.test.tsx src/features/resources/document-learning-page.test.tsx src/features/resources/document-chat-panel.test.tsx src/features/resources/file-library.test.tsx src/features/resources/paper-channels.test.tsx src/features/resources/paper-excerpt-reader.test.tsx src/features/resources/paper-panels.test.tsx src/api/papers.test.ts --maxWorkers=1
```

第二轮最终定向回归共 10 个文件、88 项通过；全前端类型检查和生产构建通过。构建有大依赖包体积及插件耗时提示。新模块的 Oxlint 检查无错误；`FileWorkspace` 原滚动恢复 `useLayoutEffect` 仍有一条 `inspectedFile` 依赖提示，该 effect 本轮未改动。

真实 PDF 浏览器检查在 1440px 桌面、390px 手机、浅色/深色及 720px 矮视口通过，页面错误、真实 API 请求和横向溢出均为 0。覆盖物理页及原矩形跳转、宽栏保持列表与窄栏自动收起、标记筛选、编辑后跨入口回看、真实鼠标选取 PDF 原文再添加批注、单条删除确认及滚动边界。夹具记录的写请求仅有原有阅读进度更新，没有自动聊天、图谱或文件写入。可见预览也已检查，并保留为交付预览；没有部署或推送。

## 第三轮：PDF 标注工具栏

按照用户补充要求，在原有 PDF.js 阅读器上增量添加工具，而不是替换阅读入口。参考 CETPath 的 `InkLayer.tsx` 中独立笔迹层、一次手势一次历史记录、整笔擦除及按页保存的交互思路；未复制其代码或资产。另核对了 [Chromium 的 PDF 脚本接口](https://github.com/chromium/chromium/blob/main/chrome/browser/resources/pdf/pdf_scripting_api.ts) 与本仓库 PDF.js 5.4.624 的编辑层类型；不依赖浏览器扩展私有接口，不改变原有选文、批注、定位与文档问答链路。

- `pdf-annotation-toolbar.tsx`：文本选择、手形拖动、画笔、荧光笔、整笔橡皮擦、撤销/重做、五色笔迹、粗细设置及清除本页笔迹。图标有可访问名称和悬浮提示，活动工具显示按下状态。清除需要确认，可撤销，不清除旧版文本高亮、批注和书签。
- `pdf-ink-layer.tsx`：独立 SVG 笔迹层，只在绘制或擦除工具下接收指针；默认不拦截文本层。页面相对坐标与相对笔宽保证缩放、跨页和虚拟化回收后恢复。一次落笔或连续擦除只写一次存储；取消、失去捕获和窗口失焦不保存半截笔迹。支持鼠标、触控、手写笔及倒置笔擦，不让第二个触点接管正在进行的笔迹。
- `pdf-ink.ts`：独立的 `lg:pdf-ink:` v1 本机存储，按账号、工作区、文件隔离，不迁移或扩展 `lg:pdf-marks:`。快速预览与完整阅读共享笔迹，同页及跨标签更新可见；收到外部更新时，旧撤销记录失效，避免用快照覆盖新数据。校验坐标、笔宽、颜色、ID、点数及总记录大小；损坏或未知版本不覆盖，存储失败真实报错，不假报成功。无明确文件隔离键的附件预览仅使用临时笔迹，并明确提示关闭后不保留。
- `file-preview.tsx` / `document-previewers.tsx`：复用原页面、缩放、背景和连续阅读结构，增加全屏及手形平移。PDF 区内支持 Ctrl/Cmd+Z、Ctrl/Cmd+Shift+Z 和 Ctrl+Y；输入框、弹层不劫持撤销。仅笔迹层响应绘制，不重建 PDF 文档或画布。
- `pdf-original-actions.tsx`：用户主动点击后，才按现有授权分段源读取原件；提供独立浏览器原生阅读和下载原件，不发送本机笔迹，不覆盖原文件。此入口整件读取上限 64 MiB，更大文件继续使用资料库下载；没有退化日常 PDF 的分段加载。新窗口阻止、读取取消和异常分段有明确处理，打开窗口不保留 opener。
- 全屏时，工具浮层、选文工具条和阅读批注编辑器挂在全屏元素内，避免被浏览器顶层遮住；从选文转到外侧对话时退出 PDF 全屏。公共浮层组件仅增加可选 portal container 参数，原有调用保持默认行为。

没有修改原 PDF，没有引入依赖、数据库迁移、后台同步、自动聊天或文件写入。笔迹不嵌入下载的 PDF，也不宣称已跨设备同步。此前尚未接上前端的论文入库后端变更保持独立，本轮不将其标记为交付完成。

使用真实产品组件及合成 PDF 进行浏览器验证，未接触真实账号、文件或学术服务。旧预览服务曾缓存另一个音频改动中已经改名的模块，现使用当前工作区的独立开发服务 `http://127.0.0.1:5225`；不重启或修改生产服务。

```powershell
$env:READER_MARKS_ORIGIN='http://127.0.0.1:5225'
node scripts/test-pdf-tools-browser.mjs
node scripts/test-reader-marks-browser.mjs
node node_modules/vitest/vitest.mjs run src/components/resources/pdf-ink.test.tsx src/components/resources/pdf-ink-layer.test.tsx src/components/resources/pdf-original-actions.test.tsx --maxWorkers=1
npm run typecheck
npm run build
```

交互预览仍为 `/scripts/fixtures/reader-workbench.html?quick`。`artifacts/pdf-tools/` 保存本轮改动前同视口截图的副本、改动后真实组件截图及画笔/全屏状态；不是重构的效果图。1440px 和 390px 浏览器检查覆盖绘制、颜色、粗细、触控点、擦除、撤销/重做、取消手势、缩放、手形平移、跨页与虚拟化、刷新恢复、两个阅读入口共享、清除确认与撤销、全屏弹层/批注、原件下载与原生窗口、原有文本选取、浅色/深色及 720px 矮屏边界。

本轮最终验证：PDF 专项 4 个文件、42 项通过；该定向命令按名称排除同一测试文件内的 10 项非 PDF 测试，不将其计为通过。扩展回归 17 个文件、169 项通过、1 项空 HTML 用例失败：当前组件对空内容显示错误提示，既有断言却仍要求存在 iframe；本轮未修改 HTML 渲染条件或该断言。该失败保留记录，不将扩展回归报告为全绿。

最终 `npm run typecheck` 与 `npm run build` 均通过，构建仍有大依赖包体积及插件耗时提示。变更文件 Oxlint 无错误；仅保留 `FileWorkspace` 原滚动恢复和连续 PDF 原滚动定位 effect 的依赖提示，新增模块没有警告。`git diff --check` 通过。

新增 PDF 工具和原阅读标记的两套浏览器脚本均在 1440px、390px 通过，页面错误、真实 API 请求、横向溢出均为 0。原回归曾发现 390×720 下展开标记后 PDF 高度约 124px，已仅收紧工具栏上下留白并重新通过不低于 128px 的原有断言，未缩小按钮或修改标记面板布局。可见预览也已打开，并通过实际拖动确认笔迹、撤销和清除按钮状态；预览保留在独立的 5225 端口，未部署、提交或推送。

## 第四轮：检索到原始 PDF 精读

接通此前尚未接前端的原件入库链路，继续使用原论文检索卡、来源详情、文件存储与现有阅读器；没有替换资料库或另建一个论文应用。仍只借鉴 CETPath 的原件与笔记分离、辅助面板按需出现、可回到原文的交互，不引入其考试/答题模型。

- `paper-document-controls.tsx` 用于检索结果和来源详情。查看结果不下载原件，打开确认框也不写入；确认域名后才提交导入，遇到新域名另行明确授权。真实请求进行中展示忙碌状态并防止重复提交；失败保持错误和重试入口，不伪造可打开的文件。
- 新增两项独立 API 客户端及返回类型：`POST /papers/import`、`GET /papers/library/{source_id}/documents`。沿用认证；新请求显式绑定当前控件所属工作区，缓存使用 `workspaceQueryKey`，身份/目标变化会重建临时状态，卸载时中止客户端请求并忽略晚到结果。客户端取消不承诺撤回服务端已完成的写入。
- 保存后提供原生文件预览入口，懒加载现有 `FilePreviewDialog`。预览不离开检索/来源详情；完整阅读和提问仍使用原来经过工作区路径约束的 `fromPreview` 路由。笔迹键与完整阅读器一致，同一文件跨这两个入口保留笔迹。预览只分配有界的阅读高度，不挤掉工具栏或产生外层溢出。
- 「PDF 已入库」不改变「仅摘要」或正文片段状态，也不自动创建解析任务、SourceLink、图谱、会话或掌握度。保留 BibTeX 和手动关联入口。只读成员不显示可执行的保存操作，但可以读取服务端批准的已有原件；普通可编辑文件关联不能冒充论文原件。
- 入库复用此前已经实现的域名、重定向、文件 ACL、SHA、文件状态、页数、体积及配额检查，失败时回滚数据库注册。保存原件不会覆盖旧的来源正文和引用组，也不复活已删除的文件。
- 补齐一处版本边界：原提供商解析校验会在比较时无条件去掉 arXiv 版本后缀，导致指定 `v1` 的请求也可能接受 `v2`。新增测试先复现失败，再将严格匹配用于带版本请求。未带版本号的请求允许解析当前版本，但先解析元数据，再复用对应版本的已有原件；新版不覆盖旧版。

新增隔离预览 `/scripts/fixtures/paper-import.html`，`?imported&saved` 展示已有原件的来源详情；页面可切换只读成员和深色。全部数据及 PDF 都是合成的；预览在 API 单例载入前截获请求，不连接真实账号、论文提供商或用户资料库。`artifacts/paper-import/` 中的改动前截图在接入产品控件前采集，改动后使用相同视口与内容，不是重构效果图。

```powershell
node scripts/test-paper-import-browser.mjs
$env:PAPER_LEARNING_ORIGIN='http://127.0.0.1:5225'
node scripts/test-paper-learning-browser.mjs
node node_modules/vitest/vitest.mjs run src/features/resources/paper-document-controls.test.tsx src/features/resources/paper-panels.test.tsx src/api/papers.test.ts --maxWorkers=1
# 以下从 backend 执行；使用项目的临时数据库隔离，不接触真实数据。
uv run --locked --extra test pytest tests/unit/test_papers.py tests/unit/test_paper_http.py tests/unit/test_paper_documents.py tests/unit/test_paper_route_permissions.py -q
```

第四轮后端 104 项通过，包括保留真实工作区依赖和数据库 RBAC 的路由矩阵、资源 ACL、原始字节与授权分段读取、重复复用、版本更新、失败回滚及非伪造来源。新加的版本回归在修复前 3 项失败、1 项通过，修复后均通过。前端扩展回归 18 个文件中 192 项通过、1 项空 HTML 断言失败；仍是第三轮已经记录的未改动逻辑，不报告为全绿。

新浏览器脚本在 1440px 和 390px 通过：取消确认不导入、逐跳域名批准、保存后仍为仅摘要、不提前加载 PDF 字节、预览实际 PDF、画笔后进入完整阅读并恢复、只读成员打开已有文件且不调用导入、不触发索引/聊天/图谱写入。浅色、深色、同视口对照、对话框边界与横向溢出均检查；页面错误和真实 API 请求为 0。可见预览中也已从来源详情打开实际 PDF 并进入完整阅读器。

最终类型检查和生产构建通过；变更文件 Oxlint 无错误或警告，构建保留现有大依赖与插件耗时提示。另在强制临时数据库/存储与 environment 密钥提供方的隔离环境补跑文件 API，11 项通过，未使用真实账号或数据。原论文渠道/片段阅读的浏览器脚本也在 1440px、390px 重新通过，未破坏保存渠道、筛选、片段检索、物理页跳转或引用复制。

本轮重点链路的前端定向用例为 20 项原件控件、11 项检索/收藏交互和 3 项 API 契约，共 34 项；它们已包含在上述 193 项扩展回归内，不重复累计为另一批通过数。

## 第五轮：主应用入口与阅读往返

实际核对 `App.tsx` 和调用点后发现，旧 `research/search` 通用搜索页已经按产品要求下线，而论文检索面板仍只挂在那个导出组件中。前面几轮的独立夹具证明了组件交互，但不能证明主应用可达。本轮补齐真实入口，不恢复已下线的通用网页搜索与抓取界面。

- 在实际 `SourcesPage` 文件搜索工具栏增加「论文」按钮，打开现有 Dialog 承载的「论文检索与渠道」。使用已有资料库路由及 `papers=search` 参数，不增加主导航或替换资料库；目录、文件名筛选、页码及视图参数保留。嵌入模式复用现有面板但去掉重复边框和可见标题，独立面板默认样式不变。
- `fromPreview` 返回资料库时带回打开论文工作区的参数。`paper-search-state.ts` 为同一账号、工作区保存最近的应用内检索状态：关键词、来源、作者、年份、开放获取、排序、筛选展开、结果、已读取的真实片段和已收藏来源。新结果替换旧结果，并只保留当前结果对应的卡片状态，不积累检索历史。
- 临时状态用现有 QueryClient 管理，禁用查询函数，不产生自动检索。`paper-search-ui` 命名空间明确排除持久化写入、恢复和写入调度；不会因输入关键词反复写入其他磁盘缓存。没有新增 localStorage/sessionStorage 草稿键，命名渠道和旧笔迹的键与模型均未改动。
- 清理账号/工作区缓存时，已挂载表单也清空；旧请求即使晚到，也不能恢复旧结果、错误或忙碌状态。新请求可立即发起。卸载、切换目标及身份变化都有回归覆盖；不把忽略旧响应宣称为服务端操作已撤回。
- 外层论文工作区仅由关闭按钮或 Escape 退出。子确认框的遮罩交互不会连带关闭整个检索工作区，避免小屏嵌套弹窗竞态。用真实指针点击嵌套确认框外侧验证：只关闭子框，不调用导入，随后仍能继续保存和阅读。

新增预览 `paper-import.html?library` 渲染真实资料库，再从其「论文」入口开始，而不是直接挂载检索组件。`test-paper-library-browser.mjs` 覆盖打开时不查询、逐字段检索、读取真实合成片段、关闭重开、不增加检索/读取请求、逐域授权、原始 PDF 预览、完整阅读与返回、收藏入口恢复、原资料库过滤不变、浅色/深色及边界检查。1440px 与 390px 均通过，另连续复跑手机流程；`artifacts/paper-library/` 保留接线前后的同视口截图。

此前空 HTML 用例的失败已按现有实现处理：空内容明确报错且不创建 iframe；新增非空内容测试，要求 `sandbox="allow-scripts"`、禁止宿主同源与顶层导航访问，并保留 `no-referrer`。这是对齐既有产品行为和补齐测试，未改 HTML 产品渲染代码，没有删除或跳过该覆盖。

最终相关前端回归 19 个文件、211 项全部通过，后端论文/真实 RBAC 与常规文件 API 合计 115 项通过。类型检查和生产构建通过，变更文件 Oxlint 无错误/警告；仍有既有大依赖及构建插件耗时提示。五套浏览器脚本（实际资料库入口、原件导入、原渠道/片段、PDF 工具、旧阅读标记）在桌面/手机重新通过，页面错误与真实 API 请求均为 0。手机端增加了嵌套遮罩回归，不用强制点击或删除断言代替修复。

## 验收对应关系

- 参考学习：固定 CETPath 提交 `5913b42672cbf6fb182552d3c2395803d0e1a5fd`，阅读其阅读/笔迹/面板代码，仅借鉴适合 LearnGraph 的交互。
- 渠道管理：实际资料库可达的命名查询、筛选、编辑与删除确认；本机账号/工作区隔离，不冒充订阅。
- 阅读学习：物理页片段检索与引用、原始 PDF 入库及预览、完整阅读、批注回访、画笔/荧光笔/橡皮及撤销重做、阅读后恢复检索上下文。
- 合理接入：沿用现有资料库、QueryClient、文件/来源实体、ACL、现有阅读器和问答/图谱入口；旧通用搜索页仍下线。
- 非破坏边界：无数据库迁移、原文件覆盖、旧笔迹迁移、自动索引/对话/图谱创建；权限、原始字节、旧版本保留、失败回滚与旧功能回归均有对应证据。没有执行生产部署、Git 提交或推送。

## 后续边界

本记录按轮次更新，前面提到的「暂未接入论文 PDF」已由第四轮补上。真正的 RSS/定时订阅采集、服务端渠道同步、跨设备笔迹、将笔迹写回 PDF、自动 OCR 和自动索引仍未承诺或实现，不用假按钮代替。这些能力涉及不同的权限、预算或隐私边界，不能从本轮的本机渠道与显式原件导入推断其已经存在。没有自动部署或推送。

第四轮当时只保证返回原路径；第五轮已补上本次应用会话内的检索上下文恢复，不承诺刷新页面后恢复临时草稿。外部服务商响应仍由受控夹具验证，没有把隔离预览或测试客户端验收宣称为真实上游和生产环境验收。
