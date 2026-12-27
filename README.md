<p align="center">
  <img src=".github/assets/learngraph-readme-hero.png" alt="LearnGraph: an interactive knowledge roadmap that grows as you learn" width="100%">
</p>

<h1 align="center">LearnGraph</h1>

<p align="center">
  <strong>An open-source AI learning workspace that turns any goal into an interactive knowledge graph, sandboxed hands-on labs, and a full-duplex voice tutor.</strong><br>
  <span>Knowledge Graph · Intellectual UI · Bidirectional Sub-Apps · Docker Sandbox · Full-Duplex Voice</span><br>
  <span>Windows Desktop (EXE) · macOS Desktop (source build) · Self-Hosted Server (Docker) · Android Client (APK)</span>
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
  <a href="#-quick-start">Quick Start</a> ·
  <a href="#-a-minimal-course-workflow">Minimal Workflow</a> ·
  <a href="#-screenshots">Screenshots</a> ·
  <a href="#-core-capabilities">Features</a> ·
  <a href="#-architecture">Architecture</a> ·
  <a href="#-development--checks">Development</a> ·
  <a href="https://sunnyboy-y.github.io/LearnGraph/?lang=en">Website</a> ·
  <a href="https://sunnyboy-y.github.io/LearnGraph/guide.html?lang=en">Docs</a>
</p>

<p align="center">
  <strong>English</strong> · <a href="./README_zh.md">简体中文</a>
</p>

<p align="center">
  <img src=".github/assets/product-question-to-notes.gif" alt="LearnGraph explains why the sky is blue and sunsets are red, then shows how to save the illustrations in a study note" width="100%">
</p>

## Which version should I use?

| Version | Best for | How it works |
| --- | --- | --- |
| **Windows desktop (EXE)** | **Best for one person on one PC** | Study directly from files on your computer. No server setup required. |
| **macOS desktop (source build)** | **Best for one person on a Mac** | The same local single-user workspace, plus zsh commands, local project folders and the native file tree. The app is not sandboxed and is not developer-signed or notarized yet. Build it with `desktop/package-macos.sh`; no prebuilt release yet. |
| **Self-hosted server (Docker)** | Multiple users | Deploy once on a server. Each person signs in with their own account. |
| **Android client (APK)** | Mobile access | Connect to an existing LearnGraph server running in Docker. The APK does not run on its own. |

## 🖼 Screenshots

<table>
  <tr>
    <th width="50%">v0.7 Multi-Tab Workspace</th>
    <th width="50%">Interactive Knowledge Graph</th>
  </tr>
  <tr>
    <td><img src=".github/assets/product-v07-workspace.png" alt="LearnGraph v0.7 multi-tab workspace"></td>
    <td><img src=".github/assets/product-graph-clean.png" alt="LearnGraph interactive knowledge graph"></td>
  </tr>
  <tr>
    <th width="50%">Intellectual UI Streaming Layout</th>
    <th width="50%">Document Learning & Source Grounding</th>
  </tr>
  <tr>
    <td><img src=".github/assets/product-intellectual-ui.jpg" alt="LearnGraph Intellectual UI structured streaming layout"></td>
    <td><img src=".github/assets/product-document-learning-clean.png" alt="LearnGraph document learning and source-grounded Q&A"></td>
  </tr>
  <tr>
    <th>Full-Duplex Voice Tutor</th>
    <th>Android Mobile Client</th>
  </tr>
  <tr>
    <td><img src=".github/assets/product-voice.png" alt="LearnGraph full-duplex voice interaction"></td>
    <td><img src=".github/assets/product-android-home.png" alt="LearnGraph Android client home screen"></td>
  </tr>
</table>

> **Why LearnGraph?** When facing an unfamiliar domain, ordinary chat gives you one-off answers and scattered threads. LearnGraph turns your goal into a persistent, growable knowledge graph so AI guides you from start to mastery—whether you want to:
> - Learn AI Agents in 3 days
> - Build a RAG project from scratch
> - Review for an exam from a PDF
> - Understand an unfamiliar open-source repo from zero

<p align="center">
  <img src=".github/assets/product-codebase-walkthrough.gif" alt="LearnGraph Desktop maps a codebase and traces a chat request from the interface to the backend" width="704">
</p>

### A Minimal Course Workflow

1. **Set a Goal & Build the Graph** — Describe what you want to learn (or upload a PDF/paper), answer a quick scoping check, and refine the generated knowledge graph and study path.
2. **Learn Around a Node** — Click any node to chat with the Agent. Responses stream with **Intellectual UI** (inline mindmaps, flowcharts, and **Stream SVG** diagrams), and you can open the **Paper Reader** or **browser-style tabs** to keep sources alongside your chat.
3. **Practice Hands-On** — Ask for an **interactive sub-app** (algorithm visualizer, parameter lab, drag-and-drop drill, or quiz) or execute code inside the isolated **Docker Sandbox**; every interaction feeds back to the Agent.
4. **Track Evidence & Keep Going** — Quizzes, exercises, and practice update node mastery and suggest the next step. Switch to **Full-Duplex Voice** anytime to review or interrupt hands-free.

> [!IMPORTANT]
> This project is in early development and is intended for evaluation, research, and collaboration. Do not use it in production.

## 🚀 Quick Start

### Windows desktop (EXE) — recommended for personal use

Run the Windows EXE and select a local file, such as your lecture notes. Try asking: “Explain the second section with examples, then quiz me with three questions.” You can skip the Docker steps below.

### macOS desktop (source build)

On a Mac with Flutter 3.50+, Node.js 20+, npm 10+ and `uv`, run `desktop/package-macos.sh`, then open `desktop/build/macos/Build/Products/Release/LearnGraph.app`. The app starts the same local single-user service on `127.0.0.1`, stores data under `~/Library/Application Support/LearnGraphDesktop`, and runs the same native tools as the Windows desktop: zsh commands, local project folders, file tree/reveal, previews, Skills, MCP and file delivery. App Sandbox is disabled so those tools can reach your files and network; app updates check the matching architecture DMG, and source builds use a temporary signature until signed and notarized. Signed and notarized distribution, including the no-Mac GitHub Actions flow, is documented in [`desktop/MACOS_RELEASE.md`](desktop/MACOS_RELEASE.md). See also [`desktop/README.md`](desktop/README.md).

### Android client (APK)

Install the APK, enter the address of your Docker-hosted LearnGraph server, and sign in. Use an address your phone can reach, not `127.0.0.1`, which points to the phone itself.

### Docker Compose — self-hosting for multiple users

For a Docker-only NAS/server installation using the complete prebuilt release, see the [NAS installation command](docs/docker-nas.md). The installer starts all four services and initializes the sandbox without building images on the NAS. Current release images support Linux x86_64 / amd64.

With Docker Compose 5.5.1+, the release workflow also publishes a source-free OCI Compose artifact in the same public GHCR package:

```bash
docker compose -p learngraph -f oci://ghcr.io/sunnyboy-y/learngraph:v0.8.6-compose up -d --no-build --wait --wait-timeout 600
```

Open `http://127.0.0.1:18000`. See [OCI installation and in-app updates](docs/docker-nas.md#oci-compose直接从-ghcr-启动) for LAN settings, Runner initialization, restart and rollback instructions. The `-compose` tag is published only after compatibility checks; an application image tag alone does not establish OCI availability.

To build from source instead:

With [Docker](https://www.docker.com/) installed:

```bash
git clone https://github.com/SunnyBoy-y/LearnGraph.git
cd LearnGraph
docker compose up -d --build
```

Open **http://127.0.0.1:18000** and register. On a new installation, the first account becomes the system administrator. [Complete setup locally](docs/deployment-and-updates.md#首次设置管理员) before exposing the service to the network.

| URL | Purpose |
| --- | --- |
| `http://127.0.0.1:18000` | Web UI & API |
| `http://127.0.0.1:18001` | Interactive sub-app preview |
| `http://127.0.0.1:18000/api/v1/health` | Health check |

The Demo account is disabled by default. To enable it locally, set `LEARNGRAPH_ENABLE_DEMO_LOGIN=true` in `.env` and run `docker compose up -d --force-recreate app`.

Docker checks for stable releases every 20 minutes by default. Admins can click the version in the upper left and select **Update now**. When the official image is pending and the release commit is verified, **Build and update** builds it locally. Use the deployment history in Settings → About → Updates to roll back.

Data is persisted in Docker volumes by default. See [Deployment & Updates](docs/deployment-and-updates.md) for backups, LAN/public access, host service connections, and in-app updates, and `.env.example` for environment variables. Pre-built release artifacts are listed on [Releases](https://github.com/SunnyBoy-y/LearnGraph/releases).

### Local Source Development

Requires Node.js 20+, npm 10+, Python 3.11+, and [uv](https://docs.astral.sh/uv/). Docker is required for the code execution sandbox.

```bash
git clone https://github.com/SunnyBoy-y/LearnGraph.git
cd LearnGraph
npm run dev:install   # Install dependencies and start dev servers
npm run dev           # Subsequent starts
```

By default, the frontend runs at `http://127.0.0.1:5173`, the API at `http://127.0.0.1:8000`, and OpenAPI docs at `http://127.0.0.1:8000/docs`. The dev script initializes `.env` from `.env.example` if missing.

## ⚡ Core Capabilities

| Capability | What It Does |
| --- | --- |
| 🌱 **Knowledge Graph** | Generates a structured learning roadmap from any goal, lets you edit nodes, and updates mastery states and next-step recommendations from learning evidence. |
| ✨ **Intellectual UI & Stream SVG** | Auto-formats answers with streaming mindmaps, flowcharts, and icons, plus progressive **Stream SVG** rendering so diagrams appear stroke by stroke without waiting. |
| 🤖 **Learning Agent & Multi-Tab Sidebar** | Explains concepts, designs exercises, runs code, and manages multiple learning files and chat sessions with a browser-style tabbed sidebar. |
| 🧩 **Interactive Labs & Sub-Apps** | Generates interactive study guides, simulations, mini-apps, and quizzes from graph nodes; user actions inside sub-apps feed back to the Agent. |
| 🛡 **Isolated Code Sandbox** | In Docker deployments, runs Agent code and file tasks inside an isolated Docker sandbox (`sandboxd`) with network disabled by default and explicit egress authorization. |
| 🧠 **Long-Term Memory** | Records traceable learning events and sources, retrieves relevant context per task, and supports memory governance. |
| 🔎 **Paper Reader & Research Library** | Built-in **Paper Reader** for side-by-side breakdown and Q&A, uploaded media/doc parsing, web search with citations, and OpenAlex / arXiv BibTeX export. |
| 🎙 **Full-Duplex Voice** | Talk and interrupt in real time with sentence-level captions. Voice and text share sessions, memory, and learning evidence; playback can use browser TTS or a cloud engine. |
| ⏱ **Goals & Scheduled Tasks** | Run pausable multi-turn `/goal` workflows in chat and schedule authorized Skill or MCP tasks. |
| 📱 **Android Client** | Connect to your self-hosted workspace from mobile with camera, share sheet, QR scan, downloads, notifications, and voice. |

### Optional: Android & Voice Setup

- **Voice input (ASR)**: Full-duplex calls require a chat model and Alibaba DashScope for real-time speech recognition. To use the browser microphone, grant permission on `localhost`, `127.0.0.1`, or an HTTPS page.
- **Voice playback (TTS)**: In **Settings → Voice & Audio → Text-to-speech**, choose **System Voice** (offline support depends on the voice), **Local AI Voice (Kokoro)** (downloads the model from Hugging Face on first use, then synthesizes in the browser), or the default **Volcengine TTS 2.0** cloud engine. The two browser options do not require a Volcengine TTS key. Save and reconnect to apply the setting. See the [browser TTS guide](docs/voice/browser-tts.md) (Chinese).

## 🏗 Architecture

```text
Web: React + TypeScript              Android: Kotlin + Compose + GeckoView
                         │
                  FastAPI Backend
       ┌─────────────────┼──────────────────┐
  Graph & Evidence    Agent / Voice / Memory   Providers / MCP / Skills
       └─────────────────┼──────────────────┘
           Docker Sandbox (sandboxd) & Controlled Egress
```

Application state defaults to SQLite (WAL) and can be migrated to PostgreSQL. Session messages, stream events, and memory events are persisted with backend-enforced auth, workspace permissions, and provider routing.

| Directory | Contents |
| --- | --- |
| [`frontend/`](./frontend) | React + TypeScript web application |
| [`backend/`](./backend) | FastAPI server, learning services, Agent, and provider adapters |
| [`sandboxd/`](./sandboxd) | Isolated Docker sandbox daemon with controlled network egress |
| [`docs/`](./docs) | Feature and architecture documentation |

Further reading: [Developer Docs](https://sunnyboy-y.github.io/LearnGraph/guide.html), [Web Research](docs/web-tool-supplements.md), [Paper Search & Library](docs/paper-search-and-library.md), [Long-Horizon Goals](docs/chat-goals.md), and [Scheduled Tasks](docs/skill-mcp-schedules-verification.md#定时任务).

## 🧪 Development & Checks

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start frontend and backend dev servers |
| `npm run dev:install` | Install dependencies and start dev servers |
| `npm run ci:local` | Check Git hygiene, run `ci:updater`, reinstall locked dependencies, build offline runtime libraries, then run `check` |
| `npm run check:git` | Reject tracked logs, temporary files, and generated output covered by ignore rules |
| `npm run ci:updater` | Run updater tests in Linux, validate four Compose configurations, and bootstrap a token without networking or a Docker socket |
| `npm run check` | Run frontend, backend, and `sandboxd` checks |
| `npm run check:frontend` | Run frontend checks |
| `npm run check:backend` | Run backend checks |
| `npm run build:frontend` | Build frontend production bundle |
| `npm run docker:up` | Generate config and start Docker Compose |

Run `npm run ci:local` from the repository root with Node.js (22 in CI), uv, Python 3.12 and Docker Compose v2 with Linux containers. Stop dev processes holding files in `node_modules` first. For an updater-only check, `npm run ci:updater` neither starts the deployment stack nor publishes images.

Keep tests and API fixtures in sync when moving modules or adding integrations. Both local and hosted checks collect all backend tests before running them, so stale imports fail early. Frontend checks use `npm --prefix frontend run test:ci` with the same worker limit and JUnit report as Actions; use `npm run check:frontend` for lint, typecheck, tests, and a production build. Ordinary chat suites can import `@/test/inactive-acp` to model an empty agent list and a null session binding; ACP suites keep their own API fixtures.

Local checks use the working tree and host OS. They do not replace cross-platform native tests, Android builds, workflow lint, secret scanning, standalone memory checks, full Docker smoke tests or release jobs. The full Docker workflow requires a fresh GitHub-hosted runner and must not be replayed on a daemon with existing deployments.

## 🤝 Contributing

Issues and Pull Requests are welcome! See the [Developer Docs](https://sunnyboy-y.github.io/LearnGraph/guide.html#architecture) for technical details.

## 📄 License

LearnGraph is open-sourced under the [MIT License](./LICENSE).

## ⭐ Star History

[![Star History Chart](https://api.star-history.com/svg?repos=SunnyBoy-y/LearnGraph&type=Date)](https://www.star-history.com/#SunnyBoy-y/LearnGraph&Date)

## 🙏 Acknowledgments

Thanks to [CC-Switch](https://github.com/farion1231/cc-switch) for its open-source contributions, which informed parts of the GitHub Copilot integration and provider quick-setup presets.

## 🔗 Links

- [Linux DO](https://linux.do/)
