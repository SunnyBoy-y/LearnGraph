<p align="center">
  <img src=".github/assets/learngraph-readme-hero.png" alt="LearnGraph：一张会随学习持续生长的知识路线图" width="100%">
</p>

<h1 align="center">LearnGraph</h1>

<p align="center">
  <strong>从一个目标出发，和 AI 一起学习、实践与成长。</strong><br>
  <span>知识图谱 · Intellectual UI · 双向交互子应用 · 隔离沙箱 · 全双工语音</span><br>
  <span>Windows 桌面版（EXE）· macOS 桌面版（源码构建）· Docker 自托管版 · Android 客户端（APK）</span>
</p>

<p align="center">
  <img alt="Project status: early development" src="https://img.shields.io/badge/status-early_development-E5A93D">
  <img alt="React 19" src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white">
  <img alt="FastAPI" src="https://img.shields.io/badge/FastAPI-0.115+-009688?logo=fastapi&logoColor=white">
  <img alt="Python 3.11+" src="https://img.shields.io/badge/Python-3.11+-3776AB?logo=python&logoColor=white">
  <a href="https://sunnyboy-y.github.io/LearnGraph/guide.html"><img alt="Developer Docs" src="https://img.shields.io/badge/docs-developer_guide-08745C"></a>
  <a href="https://github.com/SunnyBoy-y/LearnGraph/releases"><img alt="Releases" src="https://img.shields.io/github/v/release/SunnyBoy-y/LearnGraph?color=0969DA"></a>
  <a href="./LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-2EA44F"></a>
</p>

<p align="center">
  <a href="#-快速开始">快速开始</a> ·
  <a href="#-一门课的最简学习范式">最简范式</a> ·
  <a href="#-产品截图">产品截图</a> ·
  <a href="#-核心功能">核心功能</a> ·
  <a href="#-技术架构">技术架构</a> ·
  <a href="#-开发与检查">开发与检查</a> ·
  <a href="https://sunnyboy-y.github.io/LearnGraph/">产品首页</a> ·
  <a href="https://sunnyboy-y.github.io/LearnGraph/guide.html">开发者文档</a>
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <img src=".github/assets/product-question-to-notes.gif" alt="在 LearnGraph 中提问「为什么天空是蓝的，晚霞是红的」，再把图解整理成学习笔记" width="100%">
</p>

## 选择适合你的运行方式

| 版本 | 适用场景 | 使用方式 |
| --- | --- | --- |
| **Windows 桌面版（EXE）** | **个人单机首选** | 直接用电脑上的本地文件学习，无需自行部署服务器。 |
| **macOS 桌面版（源码构建）** | **Mac 个人单机** | 同样是本地单用户工作区，具备 zsh 命令、本机项目目录和实时文件树；应用不启用沙盒，尚未开发者签名与公证。使用 `desktop/package-macos.sh` 构建，暂无预编译发行包。 |
| **Docker 自托管版** | 服务器部署、多人使用 | 在服务器上部署一套服务，每位用户使用独立账号登录。 |
| **Android 客户端（APK）** | 手机访问已有服务 | 需连接通过 Docker 部署的 LearnGraph 服务，不能独立运行。 |

## 🖼 产品截图

<table>
  <tr>
    <th width="50%">v0.7 多标签工作台</th>
    <th width="50%">学习图谱</th>
  </tr>
  <tr>
    <td><img src=".github/assets/product-v07-workspace.png" alt="LearnGraph v0.7 多标签工作台"></td>
    <td><img src=".github/assets/product-graph-clean.png" alt="LearnGraph 学习图谱"></td>
  </tr>
  <tr>
    <th width="50%">Intellectual UI 流式排版</th>
    <th width="50%">文档学习与溯源问答</th>
  </tr>
  <tr>
    <td><img src=".github/assets/product-intellectual-ui.jpg" alt="LearnGraph Intellectual UI 流式排版"></td>
    <td><img src=".github/assets/product-document-learning-clean.png" alt="LearnGraph 文档学习与溯源问答"></td>
  </tr>
  <tr>
    <th>双工语音交互</th>
    <th>Android 移动端</th>
  </tr>
  <tr>
    <td><img src=".github/assets/product-voice.png" alt="LearnGraph 双工语音交互"></td>
    <td><img src=".github/assets/product-android-home.png" alt="LearnGraph Android 客户端主界面"></td>
  </tr>
</table>

> **LearnGraph 解决什么问题？** 面对陌生领域，普通对话只会零散地“回答一次”，而 LearnGraph 会把你的目标变成一张可生长的知识图谱，带着你持续学下去——无论是：
> - 三天入门 Agent
> - 从零搭建一个 RAG 项目
> - 根据一份 PDF 复习考试
> - 从零看懂某个开源项目

<p align="center">
  <img src=".github/assets/product-codebase-walkthrough.gif" alt="用 LearnGraph 桌面版梳理代码架构，逐步追踪一条聊天请求从前端到后端的处理过程" width="704">
</p>

### 🧭 一门课的最简学习范式

1. **定目标、建图谱**：输入学习目标（或上传课程 PDF/论文），确认系统梳理出的知识卡片与学习路线。
2. **围绕节点深学**：点击图谱节点进入对话，AI 通过 **Intellectual UI**（流式思维导图、流程图）和 **Stream SVG** 边输出边绘图；配合**论文阅读器**与**浏览器式多标签侧边栏**，看资料和提问无需来回切换。
3. **动手交互与沙箱实践**：需要直观理解时直接让 Agent 生成**双向交互子应用**（算法可视化、参数实验、小游戏、闯关测验），或在默认断网的 **Docker 沙箱**中执行代码，所有操作结果都会反馈给 Agent。
4. **沉淀证据、推荐下一步**：练习与实践自动记录为学习证据，更新节点掌握度并推荐下一站；随时可切到**全双工语音**边说边听、随时打断复习。

> [!IMPORTANT]
> 项目处于早期开发阶段，适合体验、研究和共同开发。请勿用于生产环境。

## 🚀 快速开始

### Windows 桌面运行模式（EXE）｜个人单机首选

运行 Windows 桌面版 EXE，选取电脑上的一份课程讲义，试着问：「请用例子讲解第二节，再出三道题检查我是否理解。」使用桌面版可以跳过下方的 Docker 部署步骤。

### macOS 桌面版（源码构建）

在安装 Flutter 3.50+、Node.js 20+、npm 10+ 和 `uv` 的 Mac 上运行 `desktop/package-macos.sh`，然后打开 `desktop/build/macos/Build/Products/Release/LearnGraph.app`。应用会在 `127.0.0.1` 启动同一套本地单用户服务，数据保存在 `~/Library/Application Support/LearnGraphDesktop`，并提供与 Windows 桌面相同的本机工具：zsh 命令、本机项目目录、文件树与访达显示、实时预览、Skill、MCP 和文件交付。应用关闭沙盒以访问本机文件和网络；源码构建默认仅临时签名。签名、公证与无 Mac 的 GitHub Actions 流程见 [`desktop/MACOS_RELEASE.md`](desktop/MACOS_RELEASE.md)，其余说明见 [`desktop/README.md`](desktop/README.md)。

### Android 客户端（APK）

安装 APK 后，填写通过 Docker 部署的 LearnGraph 服务地址，使用自己的账号登录。请使用手机能访问的服务器地址，不要填 `127.0.0.1`，它在手机上指向手机本身。

### Docker Compose 自托管部署｜适合多人使用

NAS 或服务器只安装 Docker、希望直接拉取完整发布镜像，请使用[无源码 NAS 安装命令](docs/docker-nas.md)。安装器会启动四个服务并初始化沙箱，无需在 NAS 上构建镜像。当前发布镜像支持 Linux x86_64 / amd64。

以下为从源码构建的方式：

安装 [Docker](https://www.docker.com/) 后执行：

```bash
git clone https://github.com/SunnyBoy-y/LearnGraph.git
cd LearnGraph
docker compose up -d --build
```

访问 **http://127.0.0.1:18000** 并注册。新安装的首个账户将成为系统管理员；请[先在本机完成注册](docs/deployment-and-updates.md#首次设置管理员)，再对外开放服务。

| 地址 | 用途 |
| --- | --- |
| `http://127.0.0.1:18000` | Web 与 API |
| `http://127.0.0.1:18001` | 交互式子应用预览 |
| `http://127.0.0.1:18000/api/v1/health` | 健康检查 |

默认 Demo 账户处于禁用状态。本地体验需要时，在根目录 `.env` 设置 `LEARNGRAPH_ENABLE_DEMO_LOGIN=true`，再执行 `docker compose up -d --force-recreate app`。

Docker 默认每 20 分钟检查一次正式版。管理员点击左上角版本标签，选择「立即更新」。官方镜像尚未发布且能核实提交时，可选「构建并更新」。回退入口在「设置 → 关于 → 版本与更新 → 部署历史」。

默认数据保存在 Docker 数据卷。备份、局域网和公网访问、宿主机服务连接及应用内更新见 [部署与更新](docs/deployment-and-updates.md)；环境变量见根目录 `.env.example`；各版本发布记录见 [Releases](https://github.com/SunnyBoy-y/LearnGraph/releases)。

### 源码开发

需要 Node.js 20+、npm 10+、Python 3.11+ 和 [uv](https://docs.astral.sh/uv/)。沙箱功能需要 Docker。

```bash
git clone https://github.com/SunnyBoy-y/LearnGraph.git
cd LearnGraph
npm run dev:install   # 首次安装依赖并启动
npm run dev           # 后续启动
```

前端默认地址为 `http://127.0.0.1:5173`，API 为 `http://127.0.0.1:8000`，接口文档为 `http://127.0.0.1:8000/docs`。启动脚本会在配置文件缺失时从 `.env.example` 创建。

## ⚡ 核心功能

| 功能 | 能做什么 |
| --- | --- |
| 🌱 **学习图谱** | 描述目标后生成知识路线，审核和调整节点；练习、对话与实践产生的证据持续更新能力状态和下一步建议。 |
| ✨ **Intellectual UI 与 Stream SVG** | 对话内容自动排版，流式渲染思维导图与流程图；支持 **Stream SVG** 边生成边绘制，不用干等整图完成。 |
| 🤖 **学习 Agent 与多标签侧边栏** | 结合资料、工具和记忆讲解知识、设计练习、执行代码；支持浏览器式多标签侧边栏管理多个学习文件与会话。 |
| 🧩 **交互式学习与子应用** | 从图谱节点生成教材、互动实验、小剧场和闯关测评；交互组件和子应用中的操作可反馈给 Agent。 |
| 🛡 **隔离沙箱** | 在 Docker 自托管版中，Agent 在 Docker 沙箱（`sandboxd`）中执行代码和处理文件；默认断网，联网需经过授权。 |
| 🧠 **长期记忆** | 学习过程和来源形成可追溯记录，按当前任务检索并装配到上下文；支持记忆治理。 |
| 🔎 **论文阅读器与资料研究** | 内置**论文阅读器**边读边拆解，支持上传文档/媒体解析、联网引用，以及 OpenAlex / arXiv 检索与 BibTeX 导出。 |
| 🎙 **全双工语音** | 边说边听、随时打断，支持句级同步字幕。语音和文字共用会话、记忆与学习证据；播报可选择浏览器合成或云端引擎。 |
| ⏱ **长程与定时任务** | 用 `/goal` 在会话中启动可暂停、继续的多轮任务；定时任务可按计划执行已授权的 Skill 或 MCP 工具。 |
| 📱 **Android 客户端** | 用手机连接自己的工作区，支持拍照、分享、扫码、文件下载、通知和语音。 |

### 可选配置：Android 与语音

- **语音输入（ASR）**：全双工通话仍需配置对话模型，并通过阿里 DashScope 实时识别语音。浏览器需在 `localhost`、`127.0.0.1` 或 HTTPS 页面授予麦克风权限。
- **语音播报（TTS）**：在 **设置 → 语音与音频 → 语音合成** 中，可选择 **系统语音**（能否离线取决于所选音色）、**本地 AI 语音（Kokoro）**（首次从 Hugging Face 下载模型，之后在浏览器内合成），或默认的 **火山引擎 TTS 2.0** 云端方案。前两种浏览器方案无需火山引擎 TTS 密钥。保存后重新连接通话即可生效。详见[浏览器语音合成说明](docs/voice/browser-tts.md)。

## 🏗 技术架构

```text
Web: React + TypeScript              Android: Kotlin + Compose + GeckoView
                         │
                  FastAPI 后端
       ┌─────────────────┼──────────────────┐
   学习图谱与证据     Agent / 语音 / 记忆     Provider / MCP / Skills
       └─────────────────┼──────────────────┘
                Docker 沙箱与受控出网
```

业务数据默认存储在 SQLite（WAL），系统管理员可迁移至 PostgreSQL。会话消息、流事件和记忆事件持久化保存。后端负责身份认证、工作区授权和 Provider 调用。

| 目录 | 内容 |
| --- | --- |
| [`frontend/`](./frontend) | Web 界面 |
| [`backend/`](./backend) | API、学习服务、Agent 和 Provider 适配 |
| [`sandboxd/`](./sandboxd) | 沙箱控制服务 |
| [`docs/`](./docs) | 功能与开发文档 |

沙箱默认隔离网络，外部资源和工具调用遵循授权范围。更多细节见 [开发者文档](https://sunnyboy-y.github.io/LearnGraph/guide.html)、[联网研究](docs/web-tool-supplements.md)、[论文检索](docs/paper-search-and-library.md)、[长程任务](docs/chat-goals.md)和[定时任务](docs/skill-mcp-schedules-verification.md#定时任务)。

## 🧪 开发与检查

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 启动前后端 |
| `npm run dev:install` | 安装依赖并启动 |
| `npm run ci:local` | 推送前检查：先检查 Git 文件卫生并执行 `ci:updater`，再按锁文件重装依赖、生成离线运行库并执行 `check` |
| `npm run check:git` | 拦截已被忽略规则覆盖、却仍被 Git 跟踪的日志、临时文件和生成产物 |
| `npm run ci:updater` | Linux 容器内的更新器单测、4 组 Compose 配置校验、断网且不挂载 Docker 套接字的令牌初始化测试 |
| `npm run check` | 执行前端、后端和 `sandboxd` 检查 |
| `npm run check:frontend` | 执行前端检查 |
| `npm run check:backend` | 执行后端检查 |
| `npm run build:frontend` | 构建前端 |
| `npm run docker:up` | 生成配置并启动 Compose |

在仓库根目录运行 `npm run ci:local`，需要 Node.js（CI 使用 22）、uv、Python 3.12 和支持 Linux 容器的 Docker Compose v2。请先停止占用 `node_modules` 的开发进程。只检查更新器时用 `npm run ci:updater`，不会启动部署栈或发布镜像。

移动模块或新增集成时，请同步更新测试和 API 夹具。本地与云端都会先收集全部后端测试，提前发现过期导入。前端统一使用 `npm --prefix frontend run test:ci`，与 Actions 保持相同的并发数和 JUnit 报告；`npm run check:frontend` 则同时执行 lint、类型检查、测试和生产构建。普通聊天测试可导入 `@/test/inactive-acp`，明确使用空代理列表和 null 会话绑定；ACP 专项测试保留自己的 API 夹具。

本地检查使用当前工作区和本机系统。它不替代 Actions 的跨平台原生测试、Android 构建、工作流和密钥扫描、独立记忆检查、完整 Docker 栈验收或发布任务。完整 Docker 验收要求全新的 GitHub 托管环境，不能在已有部署的 Docker 上直接重放。

## 🤝 参与贡献

欢迎提交 [Issue](https://github.com/SunnyBoy-y/LearnGraph/issues) 或 Pull Request。技术细节见[开发者文档](https://sunnyboy-y.github.io/LearnGraph/guide.html#architecture)。

## 📄 License

LearnGraph 基于 [MIT License](./LICENSE) 开源。

## ⭐ Star History

[![Star History Chart](https://api.star-history.com/svg?repos=SunnyBoy-y/LearnGraph&type=Date)](https://www.star-history.com/#SunnyBoy-y/LearnGraph&Date)

## 🙏 鸣谢

感谢 [CC-Switch](https://github.com/farion1231/cc-switch) 的开源贡献。GitHub Copilot 接入及部分供应商快捷配置参考了其预设与适配工作。

## 🔗 友情链接

- 学 AI 上 L 站：[Linux DO](https://linux.do/)
