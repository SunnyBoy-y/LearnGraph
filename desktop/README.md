# LearnGraph Desktop (Windows x64 / macOS)

这是独立的单用户桌面发行包，不是连接 Web 站点的客户端。桌面安装包与 Web 共用部分源码，但各自构建、启动、存储和升级。不需要手动启动 Web 服务、安装 Docker 或配置 sandboxd；不会使用原 Web 版本的数据库或地址。

## macOS（原生桌面）

打开 DMG 中的「LearnGraph 安装与卸载」，选择「安装或更新」后选取目标文件夹。更新时选择已有 `LearnGraph.app` 所在的文件夹。也可以直接将应用拖到目标位置。

从应用菜单选择「退出并卸载 LearnGraph」，或运行 DMG 中的「LearnGraph 安装与卸载」并选择要卸载的应用。卸载将应用移到废纸篓，默认保留当前用户的工作区。勾选删除并再次确认后会永久清除 `~/Library/Application Support/LearnGraphDesktop`，同一用户的其他安装副本也共享这个目录。

在 macOS 上安装 Flutter 3.50+、Node.js 20+、npm 10+ 和 [uv](https://docs.astral.sh/uv/)，从仓库根目录执行：

```bash
desktop/package-macos.sh                 # 重建 React 前端并打包
desktop/package-macos.sh --reuse-frontend # 复用 desktop/build/macos-ui
```

脚本生成 `desktop/build/macos/Build/Products/Release/LearnGraph.app`，并把固定版本 CPython、FastAPI 服务、前端 React 资源和运行库放进应用内的 `Contents/Resources/desktop-host/`，同时带上仓库的 `VERSION` 文件。产物按构建机的 CPU 架构生成，不是通用二进制；默认只做临时签名。公开分发需要 Developer ID 签名和 Apple 公证，完整流程（没有 Mac 也可用 GitHub Actions）见 [`MACOS_RELEASE.md`](MACOS_RELEASE.md)。`flutter run -d macos` 只启动 Flutter 外壳，缺少 `desktop-host` 时会在启动页提示。

macOS 构建**不启用 App Sandbox**：`Release.entitlements` 为空，调试配置只保留 JIT 权限。应用以当前登录用户身份运行，因此和 Windows 桌面一样具备本机能力：

- `/bin/zsh -f` 执行 `desktop_shell_exec` 与预设终端动作，可回退 `/bin/bash --noprofile --norc`；
- 绑定任意可写的本机项目目录，读取实时文件树并在访达中显示；
- 使用宿主机网络和已安装的 Chrome/Edge 做原生网页抓取；`LEARNGRAPH_SANDBOX_WEB_FETCH_ENABLED` 只控制 Docker/Web 的沙箱通道，原生桌面不需要也不读取它；
- 运行持久命令、预览、Skill 与 stdio MCP，取消或超时时清理整个进程组。

数据直接保存在 `~/Library/Application Support/LearnGraphDesktop`，服务仅监听 `127.0.0.1`。旧沙盒构建的数据位于 `~/Library/Containers/com.learngraph.desktop/Data/Library/Application Support/LearnGraphDesktop`，新构建不会自动导入；此前没有发布正式 macOS 版本，普通用户不受影响。语音导师首次录音仍由 macOS 请求麦克风权限，上传和导出继续使用系统文件面板。

与 Windows 的差异：

- 工具参数使用 `shell=auto|zsh|bash`，没有 PowerShell/CMD 的 `then` 多步参数；多行命令可直接写在 zsh 脚本里。
- 文件夹选择使用系统 `choose folder` 对话框，文件管理器是访达。
- 进程清理使用进程组；Job Object、CMD 长路径别名和 `cmd.exe` 限制在 macOS 不适用。
- 应用内检查更新并下载匹配本机架构的 DMG，退出后替换 `.app`。
- 公开分发仍需要开发者签名和公证。

## 使用

以下 Windows 安装步骤之外，macOS 直接打开上面构建出的 `LearnGraph.app`。

运行 `LearnGraph-Setup-<版本>-x64.exe` 安装，在开始菜单打开 LearnGraph；也可使用免安装发行目录，完整解压后双击 `learngraph.exe`。首次打开将自动创建本地工作区，无需注册。应用数据保存在 `%LOCALAPPDATA%/LearnGraphDesktop`，更换发行目录不会删除数据。Windows 需要 Microsoft Edge WebView2 Evergreen 运行时。外部 AI 模型仍需在桌面工作区单独配置；离线能打开和浏览本地数据，不代表在线模型离线可用。

窗口顶部没有原生菜单栏，保留标准 Windows 标题栏与窗口按钮。右键标题栏或按 `Alt+Space` 可打开窗口菜单，使用「返回桌面首页」「后退」「前进」「刷新工作区」及「打开本机终端」。终端默认打开 Windows PowerShell，失败时回退到 CMD；macOS 打开 `/bin/zsh`。默认目录为数据目录下的 `terminal-workspace`。

桌面 Agent 使用 `desktop_shell_exec` 执行原生 shell 命令（Windows 为 PowerShell/CMD，macOS 为 zsh），命令在当前桌面应用所有者的活动会话内自动运行，执行前校验已登记宿主和活动登录。项目对话使用对应项目的真实目录，其他对话使用 `terminal-workspace`；`cwd` 可选择其已有子目录。内置 Python 可用 `python` 调用。脚本执行最长 60 秒，输出最多 64 KiB，结束时清理受控进程树；目录检查与清理另计。命令以当前登录用户权限运行，可以访问本机文件和网络，**不是隔离沙箱**。后台调用及非桌面所有者登录均不能执行。桌面不检查或启动 Docker、sandboxd；Web/Docker 部署继续使用原容器沙箱。

任意命令和预定义终端动作的目录检查均在受监督进程内执行，并在启动前重新校验目录身份；目录在同一路径被替换，也不会继续运行。Windows 上 CMD 不支持的 UNC/长工作目录会明确拒绝，不允许它悄悄切到 Windows 目录执行；macOS 使用 zsh 与进程组清理。非零退出码、超时和输出超限会如实标为失败，不自动重放命令。

前后端业务源码共用，通过部署能力标志选择本机运行环境或 Docker 沙箱设置，不根据浏览器类型或端口猜测平台。后台意外停止时，桌面返回可重试的启动页，而不是停留在失效的工作区。

桌面网页抓取直接使用宿主机网络，默认允许公网、局域网和本机 HTTP(S) 地址。动态网页通过本机已安装的 Chrome 或 Edge 无头读取，浏览器按平台信息自动查找：Windows 读取注册信息，macOS 检查 `/Applications` 与常见安装位置。每次读取使用独立临时浏览器目录，已单独授权的浏览器配置可导入保存的会话状态。无需额外配置网页抓取服务。

模型每轮会收到当前项目或数据目录下 terminal-workspace 的真实路径，并以该路径解释相对文件名和命令工作目录。desktop_preview_start 可以直接预览 HTML 和多文件应用，也可以通过原生 shell（Windows PowerShell/CMD，macOS zsh）启动持续运行的开发服务器，使用命令中的 {host} 和 {port} 绑定分配的本机地址。desktop_preview_status 查询状态和输出，desktop_preview_stop 停止进程。应用退出时会关闭其预览服务和进程树。

多文件应用可使用 desktop_validate_web_app 和 desktop_publish_web_app 发布，双向交互契约通过 desktop_validate_interaction_contract 校验。桌面应用内置独立的本机子应用预览入口，以及 Three.js 等本地运行库，复用 Web 版画布、子应用事件与状态更新界面。

桌面 Agent 可在当前工作区执行编码任务。desktop_write_file 创建源码，desktop_edit_file 按读取到的 SHA-256 精确修改已有 UTF-8 文件。desktop_run_command 启动依赖安装、构建、测试和 Git 等命令，desktop_get_command 跟踪输出与退出码，desktop_stop_command 取消进程树。项目依赖可以按任务需要安装，Windows 上 Node 项目可使用 npm.cmd install，Python 项目用 `.venv/Scripts/python`；macOS 使用 npm install 和 `.venv/bin/python`。长命令持续运行到完成或取消，桌面退出时清理。Three.js 可在桌面 HTML 画布内使用内置模块并通过 WebGL 渲染。

服务仅监听 `127.0.0.1`，首次由系统分配空闲端口，随后优先复用该工作区端口以保留界面状态；端口冲突时重新分配，不会连接其他实例的服务。单个数据目录仍由独占锁保护。没有窗口进程就没有后台常驻服务。启动故障查看该数据目录内的 `startup.log`。

## 可选便携模式

在仓库根目录双击 `build-windows-portable.bat`，按 `VERSION` 构建 `desktop/build/LearnGraph-Portable-<版本>-x64.zip`。完整解压到可写目录，双击 `Start-LearnGraph.bat` 或 `learngraph.exe` 启动。安装版使用 `build-windows.bat`。两种发行包可从同一份干净的未标记目录用 `build-installer.ps1 -Package <目录>` 封装，便携版追加 `-Portable`。

退出 LearnGraph，双击便携目录中的 `Uninstall.exe`。默认保留同目录的 `LearnGraphData`，勾选并再次确认后会永久删除该目录。便携版打包也需要 NSIS 3。

每份新建的便携工作区使用 `LearnGraphData/profile-id.txt` 区分 Windows 凭据。移动或升级时请保留整个数据目录。安装版沿用原有凭据，其他 Windows 用户或电脑需要重新配置密钥。

默认安装包和未标记的发行目录使用上面的用户数据目录。需要数据随程序保存时，在构建机运行：

```powershell
pwsh -NoProfile -File desktop/package-windows.ps1 -Portable
```

脚本在完整发行目录生成 `learngraph.portable` 标记。该模式仍使用上游 WebView2、React 和内置 Python/FastAPI，本地服务只监听回环地址，不连接外部工作区。程序按 exe 位置将数据保存到同级 `LearnGraphData/`，与启动工作目录无关；数据目录准备失败会报错，不转存到用户目录。

- 数据库、存储、记忆、启动日志及默认终端工作区在 `LearnGraphData/` 下；WebView 浏览器数据在 `LearnGraphData/WebView2/`。
- 启动器在 Flutter、WebView 和本地服务初始化前设置 `TEMP`、`TMP` 为 `LearnGraphData/cache/tmp/`，并将 Python 字节码及 pip、uv、npm 的缓存指向同一数据树；本机命令、Skill 和 MCP 继续过滤应用密钥，只继承指定缓存变量。
- 便携包升级时先退出程序，保留 `LearnGraphData/` 和标记，再替换程序文件。不要把便携载荷编入安装器；PowerShell 和 NSIS 构建入口都会检查，避免程序目录替换或卸载时删除数据。
- 测试便携程序需复制完整载荷到独立可写目录；旧 `preview-windows.ps1` 和 EXE 冒烟脚本会提示先复制，不会把环境变量隔离误认为便携数据隔离。无标记的预览和安装器测试保持原路径。

便携模式不会自动导入 `%LOCALAPPDATA%/LearnGraphDesktop` 的旧数据。迁移前先退出程序并备份，空的便携数据目录可由旧数据目录的完整副本替换。项目目录和 MCP 程序/工作目录仍保存绝对路径，换盘符后需重新绑定；密钥继续使用上游系统凭据库机制，跨 Windows 用户或电脑需重新配置模型及 MCP 凭据。Windows/显卡自身缓存、用户选择的外部项目目录，以及用户脚本或第三方 MCP 明确选择的其他写入路径不由此模式接管。

## Skills 的本机执行

桌面版的「运行包内脚本」及模型的 `lg_skill_run_script` 使用本机运行时，不创建或探测 Docker 容器。Python 使用发行包内置解释器；JavaScript 需要本机已有的 Node.js，缺少时明确提示，不自动安装。完整原始包（包括辅助模块及二进制资源）按版本校验后复制到当前项目或终端工作区的 `skills/<标识>/<运行标识>/`，不会重写包代码来伪造执行结果。新建桌面 Skill 的模板也使用本机执行说明，已有用户包保持原样。

脚本在当前桌面应用所有者的活动会话内自动运行，执行最长 60 秒，输出最多 64 KiB，结束时清理受控进程树。目录与解释器检查限时 20 秒、原始包文件准备限时 60 秒，进程清理另计；前端与聊天的等待时限已包含这些阶段。文件读取与写入不在请求线程内进行。模型调用还需当前 Skill 版本已启用并授权；后台身份、撤销登录、准备期间变更版本或撤销授权均不能执行，执行时变更会停止受控任务，完成边界也会再检查授权。桌面返回最终结果，不使用容器任务队列或 `sandbox_get_job`；更长的持久后台任务尚不在此执行路径内。

`cwd_mode=package` 使用复制后的包根目录，`cwd_mode=workspace` 使用当前项目根目录。脚本可通过 `LEARNGRAPH_SKILL_ROOT`、`LEARNGRAPH_WORKSPACE_ROOT` 和 `LEARNGRAPH_OUTPUT_DIR` 获取包、工作区及输出目录；运行文件可在本机文件树中查看。执行环境不会自动继承 LearnGraph 的密钥环境变量，但脚本仍有当前登录用户的文件和网络权限，**不是隔离沙箱**。依赖 Linux 二进制或额外库的包不保证直接可用，失败时返回真实诊断，不会偷偷回退 Docker。Web/Docker 部署仍使用原隔离沙箱路径。

## MCP 的本机运行

桌面版的 stdio MCP 使用「本机启动」，配置程序 argv、已有的绝对工作目录和可选环境变量，不填写 Docker 镜像。登记配置不会运行程序；审核并审批该配置后，探测和调用在当前桌面应用所有者的活动会话内自动执行，能力快照及工具授权继续生效。模型后台调用、其他登录身份、准备期间撤销授权或变更配置均不能执行；运行期间变更授权或配置的结果也不会入库。

规范读写、密钥读取、目录与程序检查在受监督进程中完成，准备限时 10 秒，列表元信息读取限时 5 秒（另含清理）。列表按批读取，不为每一行反复冷启动进程；暂时不可读的已登记规范会明确提示，环境变量不会被误报为「无」。登记和删除互斥执行，冲突时明确返回忙碌；登记不会启动所配置的 MCP 程序。目录或解释器在准备后被替换会阻止启动，运行中撤销授权会停止受控进程。桌面专用等待时限包含准备、探测和调用，云端请求保持原来的时限。

Windows 上进程工作目录与长路径文件读取的限制不同（macOS 不适用长路径别名与 CMD 限制）。非 CMD 的长目录启动只在系统已有短路径别名且目录身份一致时使用该别名；不会创建映射、修改短文件名设置或切到其他目录，没有可用别名时需改用较短的项目路径。CMD 不支持的 UNC/长目录会直接拒绝。长文件仍可由文件树和受监督文件读取路径处理。原生 MCP 仍为有界单次会话，不是持久后台会话管理器。

`python` 使用内置解释器；Node.js 和其他 `.exe` 使用本机安装的程序。`npx`/`npx.cmd` 经 Node.js 直接运行 npm CLI，不通过 CMD 拼接参数，固定为离线且不自动安装；只接受已安装或缓存的包名，不接受 `-y` 等 npm 选项。缺少 Node.js/npm 或包时应先由用户安装，不自动下载，不回退到 Docker。配置的程序仍有当前登录用户的文件与网络权限，**不是隔离沙箱**。

环境值使用版本化密钥存储加密在该桌面数据目录的 `mcp-native/` 中，API 只显示变量名；结果中的环境值会被脱敏。环境变量输入留空保留原值，显式 `{}` 清空；重新登记会使已有审批与授权失效，删除服务也会移除本机加密配置。子进程不继承 LearnGraph 密钥环境变量，执行有时间和总输出上限，并通过 Windows Job Object 或 macOS 进程组清理整个进程树。

Web/Docker 仍使用固定镜像摘要及原隔离 stdio runner。本机配置不能被服务端当作容器命令解释，既有远端 HTTP MCP 保持原路径。

## 本机文件交付

本机命令或 Skill 生成文件后，Agent 可调用 `desktop_publish_file(path=...)`，把当前项目中的已有文件发布为对话文件卡片。未关联项目的会话使用桌面应用的 `terminal-workspace`。此工具只读取并保存文件快照，不移动、重写或删除原文件，不执行文件，也不创建 Docker 容器；读取受当前桌面登录、会话范围与文件大小限制约束，正在写入或被重定向的文件不会被当作稳定快照发布。

文件卡片显示「本机文件」和「文件快照」。卡片的预览、下载使用发布时保存的字节，即使磁盘原文件后来修改或删除，旧卡片仍保留原来的内容；文件树则始终表示本机磁盘上的实时文件。中文显示标题不会替换下载文件的原始扩展名，下载失败时可以直接重试。读取、保存中以及发布失败都有明确状态，不会将失败当成已交付文件。

原生 Agent 的会话文件列表同时保留附件和已发布快照的 `file_id`，不再只返回目录条目。它也继续提供浅层目录信息，分别供 `read_session_file` 与 `desktop_list_files` / `desktop_read_file` 使用。Web/Docker 继续使用原有文件发布工具和沙箱产物标识。

## 本机实时预览

文件树中的路径读取本机磁盘当前内容；对话文件卡片中的 `file_id` 仍表示已保存快照，两者不会混用。项目和普通会话的实时路径都校验活动桌面所有者，通过受监督进程读取文件信息与分段，不因为属于项目就绕过本机权限校验。

本机 PDF、EPUB、文本及浏览器支持的媒体可使用限时、单文件版本链接分段读取；大 PDF 不再必须整块塞进 16 MiB 的旧预览入口。普通云端路径预览与非 Range 请求的原有限制保持不变。本机路径下载使用 URL，不先把整个大文件装进 JavaScript Blob。

本机文件预览工具栏提供刷新按钮，适用于文件在外部编辑器保存后重新读取；同尺寸改写也会更新版本。链接绑定会话、路径、目录与元数据版本，每次请求都重新校验登录及权限；内容或目录变化时需刷新，不会拼接两个版本的分段。元数据版本不是内容 SHA-256，保存快照的校验语义保持独立。文件类型、编解码器和额外转换依赖仍按当前可用能力处理，不会偷偷回退 Docker。

## 原始附件与文件 I/O

智能体模式准备附件或调用 `read_session_file(target='workspace')` 时，会把原始字节实际复制到项目目录；没有关联项目的已保存会话则使用 `terminal-workspace`。输入副本按文件身份分目录存放，校验大小和 SHA-256，不依赖文本索引。已有一致副本可复用；用户改过或正在占用的副本不会被覆盖，会选择另一个输入路径。文件名会适配 Windows 保留名称、UTF-16 长度和长路径，并保留扩展名。上传类型限制保持不变，不因此允许上传原先禁止的可执行文件或磁盘镜像。

本机目录列表、文本/快照读取及附件复制由固定受监督进程执行。目录、路径校验也在该进程中完成，避免离线共享盘把聊天请求线程卡住。读取限时 20 秒、附件复制限时 60 秒（另含进程清理）；同时最多四项文件操作。附件遵守上传大小设置，单次复制另有 2 GiB 上限。超时会请求结束整个进程树；如果 Windows 仍在取消设备 I/O（macOS 用进程组清理），会明确报告清理待完成并保留并发名额，不会假报成功或继续起无限多个读进程。磁盘错误后文件树停止自动轮询，可由用户重试。

后台任务仍可按原有工作区权限读取应用文件存储中的附件，但不会把逻辑引用说成已经复制到本机，也不能因此获得任意本机项目访问权。任意命令、Skill 和 MCP 的本机执行均限于当前桌面应用所有者的活动会话，并自动校验宿主、会话及工作目录身份。实时路径读取、命令/Skill 与 MCP 准备已有受监督路径，通用后端存储及项目创建尚未全部完成这一改造。硬中止的 Skill 准备可能留下未执行的隐藏暂存目录；MCP 加密文件与数据库也不是跨介质原子事务，中断后的恢复仍待验收。完整范围见 `VERIFICATION.md`。

## 本机项目目录

EXE 版新建项目只需提供「项目目录」：可以输入新目录的绝对路径，或点右侧文件夹按钮选择已有目录。目录为必填，项目名称自动取末级文件夹名，也可以按需修改，不需要额外选择单个文件。已有文件不会因为创建项目被覆盖，同一目录不能重复绑定项目。

项目内的会话、子会话共用该目录，文件区直接读取磁盘文件，导入资料、会话附件及工作区产物也会写入项目目录。本机终端诊断以当前项目目录运行。改名只修改项目显示名称，归档或删除项目不会删除磁盘文件；文件夹被移动或删除时会明确报错，不会悄悄创建空目录。旧版未绑定目录的项目保持原样，Web 版仍使用原有存储。

桌面的「会话文件」显示本机文件树，按需展开单层目录，包含空文件夹，目录较大时分页加载；不会为显示附件而递归扫描整个项目。默认隐藏隐藏文件，可手动显示，跳转到其他位置的链接不会被跟随。单目录最多扫描 20000 项，每页最多 500 项，达到上限会明确提示。展开状态按项目保存，文件仍使用原有预览器；会话附件保留在单独分组。顶部文件夹按钮可在访达（macOS）或资源管理器（Windows）中打开当前根目录，只打开目录，不运行文件。

`desktop_list_files` 和 `desktop_read_file` 供桌面 Agent 直接读取当前项目，支持 Windows 路径分隔符以及 UTF-8、UTF-16、GB18030 等文本编码。此类读取不会调用 Docker；任意原生 shell 命令在当前桌面应用所有者的活动会话内自动执行。文件树目前需要选择已保存的会话，新建会话尚未落盘时不会提前浏览项目。

## 本机模型配置与更新通道

在模型连接页的「导入配置」中，可发现当前登录用户的 Codex 与 CC Switch 配置（Windows 与 macOS 均按用户目录读取）。Codex 支持 `CODEX_HOME` 或用户目录下的 `.codex`；CC Switch 支持 `.cc-switch/cc-switch.db` 及旧版 JSON 配置。扫描只读，先预览、再勾选导入，原工具配置不被改写，密钥沿用 LearnGraph 加密存储。订阅账号的 OAuth 刷新令牌不会被复制，需在 LearnGraph 单独授权。Docker 部署仍只读取明确授权挂载的来源，不扫描访问者或服务运行者的个人主目录。

左上角版本标签（收起时为下载图标）与「桌面版本与更新」统一在应用内检查、下载和校验更新，不会回退到浏览器下载。默认稳定版自动检查，保留已有关闭设置；运行期间约每 20 分钟检查，可关闭或切换预发布通道。GitHub API 不可用时，稳定版读取同仓库正式发布页中的实际附件，并从该发布的 `.sha256` 附件补齐校验信息。缺少可靠校验信息时在应用内提示失败并允许重试，绝不安装未经校验的文件。发布 Windows 的 EXE、ZIP 时须同时上传构建脚本生成的同名 `.sha256` 文件。

Windows 安装版匹配 `LearnGraph-Setup-<版本>-<x64或x86>.exe`，便携版匹配 `LearnGraph-Portable-<版本>-<x64或x86>.zip`，按当前进程的实际位数隔离更新，32 位进程在 64 位 Windows 上也不会误取 x64 包。优先复用同架构 ZIP 中未变化的文件，无法复用时仍在应用内下载完整包。点击「重启并更新」后，独立更新进程等待应用和本地服务退出，备份 SQLite，在原安装磁盘暂存并替换程序，再重新启动；安装版保留原数据目录，便携版原位保留 `LearnGraphData` 和非程序文件，无需用户解压 ZIP 或迁移数据。只有 EXE 时使用内置下载得到的 NSIS 安装器更新模式，原生显示安装进度。

macOS 的 Intel 与 Apple Silicon 分别匹配 `macos-x86_64.dmg` 与 `macos-arm64.dmg`。更新器在应用内下载、校验并暂存新版，使用系统 `hdiutil`、`ditto`、`codesign` 处理镜像和签名，校验 Bundle ID、版本及既有 Developer ID 团队，正式签名应用还须通过 Gatekeeper 评估。确认后自动退出、替换原 `.app` 并重新启动，不再要求用户打开镜像拖动替换。ZIP/DMG 更新会等待工作区就绪，启动失败时停止新版并尝试恢复旧程序及更新前数据库；备份保存在数据目录的 `update-backups`。已准备的下载可以跨应用重启恢复，完成后的下载与临时运行时会在下次检查时清理。

首次运行安装器时，Windows 与 macOS 都会识别原安装位置、提示替换旧版并保留数据，确认后关闭正在运行的应用再安装。Windows 缺少 WebView2 时通过微软签名的引导程序原生安装，可重试或取消，不打开浏览器。

主窗口退出后，独立更新进程仍会显示系统原生进度窗口；Windows 使用 Shell 的 `IProgressDialog`，macOS 使用单独的 AppKit 辅助程序。窗口覆盖校验、安装和重新启动阶段，避免校验大量程序文件时出现无反馈的空档。Windows 辅助程序包含 `asInvoker` 清单，无需管理员权限。

### Windows 32 位构建

支持 Windows 10 及以上 x86 安装版和便携版。在具备 Visual Studio x86/x64 C++ 工具链的 Windows 构建机上使用 `desktop/build-installer.ps1 -Architecture x86`，便携版追加 `-Portable`。也可分别运行 `build-windows.bat -Architecture x86` 和 `build-windows-portable.bat -Architecture x86`。x64 维持 Flutter 外壳；x86 使用同一套现有原生 WebView2 适配器及相同的 Python 服务、React 工作区。

x86 独立打包 32 位 CPython 和原生扩展，需要时从锁定源码构建依赖。Playwright 的 Python win32 轮子内含 x64 Node，因此构建时替换为经过固定 SHA-256 校验的官方 Node 22 LTS x86 运行时（满足该版驱动的 Node >=20 要求）。命令行入口使用按目标架构编译、可随目录移动的 Python 启动器。`verify_payload.py` 检查随包 EXE、DLL、PYD 的真实 PE 架构，阻止仅将 x64 包改名为 x86。`.github/workflows/windows-desktop.yml` 独立构建并测试 x64/x86 两种 EXE 与 ZIP，产物保存在 Actions Artifact；不会自动发布 GitHub Release。

macOS 仅匹配 `LearnGraph-<版本>-macos-<架构>.dmg`，升级时替换 `.app` 并保留 `~/Library/Application Support/LearnGraphDesktop`。


## 安装、升级和卸载（Windows）

- 安装完成页可分别勾选「创建桌面快捷方式」和「立即启动 LearnGraph」，两项默认勾选。
- 首次安装默认使用 `%LOCALAPPDATA%\Programs\LearnGraphDesktop`，可选其他盘的空文件夹。升级默认沿用上次的目录。要移动程序，退出 LearnGraph 后重新运行安装器，选取新位置。安装完成后会清理旧的程序文件。
- 程序文件先解包到暂存目录，成功后再切换，避免把新版文件与旧版混在一起。应用数据始终独立存放于 `%LOCALAPPDATA%\LearnGraphDesktop`，覆盖升级不会删除数据。升级前仍建议退出程序后备份该数据目录。
- 从 Windows「已安装的应用」或程序目录的 `Uninstall.exe` 卸载。默认保留工作区，静默卸载也保留。勾选删除并再次确认会永久清除 `%LOCALAPPDATA%\LearnGraphDesktop` 中的对话、笔记、附件、设置和工作区文件。外部项目和独立便携版使用各自的目录。
- 安装包没有代码签名时，Windows 可能显示未知发布者提示。公开分发前，应使用项目签名证书签名并公布 SHA-256。

使用同一份源码、不同构建入口：Windows 构建脚本编译 Flutter 外壳、React 与内置 Python/FastAPI，并将完整产物打成一个安装文件；Docker 部署仍使用同仓库的 Docker Compose 和 Docker 沙箱。以后更新时，只需重新运行桌面打包命令并发新版安装器，不需要在用户端安装源码构建工具。修改 React 或 Python 后也要重新打包，不能只替换启动器。

在构建机安装 NSIS 3.13，将其 `makensis` 放在 PATH，或用 `-Makensis` 指向编译器：

```powershell
pwsh -NoProfile -File desktop/build-installer.ps1
```

输出为 `desktop/build/LearnGraph-Setup-<版本>-x64.exe`。发布新版本时更新仓库 `VERSION`，也可用 `-BuildVersion` 覆盖安装器显示版本；已完成发行目录的重复封装可以传 `-Package`。升级回归用两个不同版本的 `-SmokeIdentity` 安装包及 `desktop/host/smoke_installer.py`，只会测试独立安装标识和测试数据。
## 构建与测试

构建后可运行 `pwsh -File desktop/preview-windows.ps1` 打开独立测试工作区，不覆盖已安装版本或使用其数据。验证范围与未完成的验收见 `VERIFICATION.md`。

在 Windows x64 安装 Flutter 3.50.2、Visual Studio C++ 桌面开发组件、Node.js 24 和 uv，运行：

```powershell
pwsh -NoProfile -File desktop/package-windows.ps1
```

发行文件位于脚本输出的 `desktop/build/standalone-…` 目录。脚本构建桌面界面、内置 React 静态资源与 FastAPI 服务，并附带锁定的 Python 依赖。WebView2 SDK 按原 CMake 校验固定版本。可以通过 `-PayloadOnly` 单独验证本地服务和依赖：

```powershell
python desktop/host/smoke_windows.py '<发行目录>/desktop-host'
```

需要固定前端来源时，可用 `-FrontendDirectory '<独立前端构建目录>' -ReuseFrontend` 打包，避免并行开发更新共享 `frontend/dist`。原始 JSON-RPC 协议模块会随发行包一起复制，Windows 不因此引入 Docker Engine 或容器镜像依赖。

发布前还要实测新 Windows 用户双击完整发行包、两次启动持久化、打开并退出终端，以及未安装 Docker 的机器。不以沙箱 Docker 冒烟测试代替桌面验收。
