# Windows 桌面端验证记录

本次使用上游提交 `b1e1b18f45999c0820f2503287098a901d75f321`。对照 GitHub 文件树校验了全部 2,792 个原始文件，其中 9 个 Windows 脚本按仓库的 `.gitattributes` 统一换行后匹配。改动集中在新增的 `desktop/` 和根目录 README 的桌面入口。

## 发行构建

| 检查 | 结果 |
| --- | --- |
| 工具链 | Windows x64、Flutter 3.50.2、Dart 3.14.2、Visual Studio Build Tools 2022 17.14.45、MSVC 19.44、Windows SDK 10.0.26100.0。 |
| `flutter analyze --no-pub` | 通过，无分析问题。 |
| `flutter test --no-pub --reporter expanded` | 4/4 通过，覆盖地址规范化、非法输入、设置文件损坏及重写、原生连接失败后的重试。 |
| `flutter build windows --no-pub --release` | 通过。输出包括 `learngraph.exe`、Flutter 引擎 DLL、AOT 应用、字体和资源。WebView2 Loader 已静态链接，SDK 声明随发行包分发。 |

## 实际桌面窗口

将真实 Vite 生产构建与 FastAPI 通过同一回环地址提供给 Release 可执行文件，使用独立 SQLite 测试库、桌面设置与 WebView2 用户目录。用进程专属的调试端口驱动 WebView2 页面，通过原生窗口菜单和键盘验证返回与重连。调试端口只在这次测试的子进程环境里开启。

| 操作 | 观察到的结果 |
| --- | --- |
| 启动、登录 | LearnGraph 原生窗口内显示登录页；点击「试用 Demo」后进入受保护的工作区。 |
| 对话和历史 | 在桌面输入框发送消息，经真实后端与本机 OpenAI 兼容测试服务收到回复；刷新后，同一会话地址再次显示该回复。 |
| 学习图谱和练习 | 从页面链接进入图谱书架；练习中心成功切换到自由练习分区，活动标签随之变化。 |
| 资料上传 | 点击「上传资料」，通过 WebView2 的文件选择事件提交一个 Markdown 文件。资料库显示文件名，刷新后仍在列表中。 |
| 切换界面 | 原生「工作区 → 返回连接页」关闭当前网页视图；在 Flutter 地址栏按回车可重新进入同一已登录工作区。 |
| 进程重启 | 完全关闭客户端后重新启动；自动连接原地址，保留登录状态，能够再次打开资料库。 |

## 上游业务回归

- 前端 TypeScript 检查与 Vite 生产构建通过。完整 Vitest 最终一轮 **308 个测试文件、2,003 个用例通过**。图谱绑定测试 `src/lib/session-graph-binding.test.tsx` 在早先一轮出现过间歇性失败；上游 lint 报告 141 个 warning、0 个 error。
- 后端实际运行 `python -m pytest -q tests/api/test_auth_http.py tests/api/test_goals_graphs_http.py tests/api/test_files_http.py tests/api/test_practice_http.py tests/api/test_chat_http.py`，**57 个用例通过**，3 个 warning。
- 在测试 SQLite 库上通过 32 项协议检查，涵盖认证、工作区、图谱、上传和读取、文件 Range 请求、聊天 SSE 完成事件及持久化、分享与登出。生产前端首屏引用的 93 个本地 JS/CSS 资源均返回 HTTP 200。

## 未验证项

- 实际第三方模型生成的教学内容、语音识别/合成、麦克风录音及第三方 OAuth 未作端到端验收。测试环境使用回环模型服务，无外部凭据或真实录音输入。
- Docker 沙箱执行、独立端口的动态子应用以及 PostgreSQL 部署未实测。本轮后端使用源码启动、SQLite 和已构建的生产前端。
- 多显示器之间的物理 DPI 切换、远程 HTTPS 部署及无开发工具的新 Windows 机器未实测。窗口包含尺寸和 DPI 处理，发行包在本机 Windows 环境验证。
- 文件上传验证覆盖网页选择事件到服务端持久化；未手动点选 Windows 系统文件对话框，也未验收所有外部站点和下载格式。
