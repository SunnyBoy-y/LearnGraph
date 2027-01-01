# 部署与更新

## 首次设置管理员

新安装：保留默认的本机监听，打开 `http://127.0.0.1:18000` 注册。第一个成功注册的账户是系统管理员，之后注册的账户是普通用户。完成首次注册后再开放局域网访问或接入反向代理；提前对外开放会让其他访问者也能先注册。已有安装继续使用原账号。

## Docker 配置与备份

无需源码的发布镜像部署可使用 [OCI Compose 或 Docker-only 安装器](docker-nas.md)。OCI 部署保留应用内更新与回滚；它使用更新器镜像中的同版配置，不需要宿主机挂载 Compose 或 VERSION 文件。重新创建已通过网页更新的 OCI 部署时，按该文档导出并叠加当前镜像选择，避免重新选择初始版本。

直接运行 Docker Compose 可使用内置默认值。通过 `node scripts/compose.mjs` 首次启动时，脚本会根据根目录 `.env.example` 生成 `.env`。默认 SQLite 数据库、上传文件、主密钥和沙箱状态保存在 Docker 数据卷；PostgreSQL 迁移后还需备份独立数据库卷。升级前先验证备份，避免使用 `docker compose down -v` 或 `docker volume prune` 删除数据。

```bash
LEARNGRAPH_EXPECTED_PROJECT=learngraph ./scripts/docker-update.sh --check
LEARNGRAPH_EXPECTED_PROJECT=learngraph ./scripts/docker-update.sh --backup-only
```

`LEARNGRAPH_EXPECTED_PROJECT` 要与实际 Compose 项目名一致。备份包含敏感恢复材料，应妥善保存。应用内全站备份与恢复说明见 [全站备份与恢复](../backend/SITE_BACKUP.md)。数据库迁移与容器拓扑见 [容器拓扑迁移](container-topology.md)。

日常兼容版本升级默认不复制主库或数据卷：

```bash
LEARNGRAPH_EXPECTED_PROJECT=learngraph ./scripts/docker-update.sh
# 使用指定镜像时，在命令后加上镜像名和版本标签。
```

网页更新、自动安装和命令行更新默认都复用原数据库。SQLite 启动迁移把结构变更、数据修改、结构校验和外键校验放在同一事务，失败或提交前进程退出时回滚；健康检查失败时更新器恢复上一版本程序，不覆盖已提交的业务数据。兼容标记不同的版本禁止自动切换。事务不能修复磁盘损坏或已提交的业务逻辑错误。

首次升级本地 SQLite 时，先停旧写入者，挂载完整数据目录。新版自动转换并保留原文件，不额外复制整库。不要只备份 `learngraph.db` 或让旧镜像直接接管已分库的数据卷。空间、断点续传及重来命令见 [SQLite 分库与恢复](storage/sqlite-stream-journals.md)。

需要独立恢复副本时，可在网页勾选备份，或使用 `--database-only` 显式备份主库后升级、`--with-backup` 备份主库和数据卷后升级、`--backup-only` 仅备份。显式备份分别保留最近 `BACKUP_KEEP` 份。常规结构迁移前整库快照默认关闭，可通过 `LEARNGRAPH_SQLITE_MIGRATION_BACKUP_ENABLED=true` 显式开启。历史快照不会因关闭开关自动删除。目标镜像已经健康运行时，命令行更新直接结束。

日常源码构建可使用 `docker compose build app`，复用上一次的依赖和运行时镜像层。只修改版本号不会重新安装系统依赖或重新打包前端。拉取发布镜像时，与本机已有镜像内容相同的层可直接复用。

构建上下文采用 `.dockerignore` 白名单，只读取应用与 sandboxd 所需的源码、锁文件和资源；本地虚拟环境、工作树、桌面安装包及验证产物不参与扫描。新增 Docker `COPY` 输入时，需同步更新白名单。Python 依赖与应用资源使用独立镜像层，SQLite 更新不会连带重新复制整个虚拟环境。SQLite 编译与应用系统依赖使用不同的 apt 缓存，避免并行构建互相等待缓存锁。

排查耗时时可执行 `docker compose --progress plain build app`，分别查看 `load build context`、依赖安装、前端编译和 `exporting to image` 的用时。首次生成新镜像层仍可能较慢；日常构建保留 BuildKit 缓存，不需要加 `--no-cache` 或清理缓存。构建配置回归检查：`python -m unittest discover -s docker/tests -v`；设置环境变量 `LEARNGRAPH_TEST_DOCKER_BUILD=1` 可额外验证 BuildKit 实际过滤后的上下文（需要 Docker）。

局域网访问可在根目录 `.env` 中设置监听地址。需要从其他设备预览交互式子应用时，为预览配置单独的 HTTPS 域名，并反向代理到预览端口（默认 `18001`）。下例域名需替换为实际地址：

```dotenv
LEARNGRAPH_LISTEN_HOST=0.0.0.0
LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN=https://preview.example.com
```

预览地址只填源，不带路径。明文 HTTP 只允许 `localhost` 和 `127.0.0.1`，局域网 IP 也不例外。网页中已保存的预览地址优先于环境变量。修改 `.env` 后使用原部署的 Compose 文件和 profile 执行 `docker compose up -d`。Docker 选项见根目录 `.env.example`；`backend/.env.example` 面向源码开发，不会自动传入容器。

Docker 部署访问宿主机 Ollama 等服务时，可在宿主机运行 `node scripts/host-bridge.mjs`，并在生成的 `data/host-bridge/host-services/` 注册表中启用所需服务。公网访问需自行配置反向代理或内网穿透：主站使用 18000，交互式子应用预览使用 18001；源码模式对应 5173 和 8001。预览公网地址通过 `LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN` 配置。源码模式另需在 `frontend/.env` 配置 `LEARNGRAPH_PUBLIC_ORIGIN`。

## 应用内更新

### 默认 Docker Compose 部署

`docker compose up -d --build` 同时启动独立的 `release-updater`。旧部署需要先在原部署目录用包含此功能的代码重建一次。服务启动时检查 GitHub 正式版，之后每 20 分钟检查一次。安装默认需要系统管理员确认。将端口、挂载等部署变量保存在项目根目录的 `.env`，便于更新器核对运行配置。

首次安装时，内置配置和 `.env.example` 都默认使用 `LEARNGRAPH_UPDATE_SERVICE_ENABLED=true`。此值仅在初始化更新器状态时读取。之后由管理员在「设置 → 关于 → 版本与更新」管理开关，重启后沿用已保存的选择。自动安装默认关闭。

如果旧部署因 `LEARNGRAPH_APP_VERSION` 与镜像内 `VERSION` 不一致而反复重启，在原部署目录拉取包含修复的代码后，按原项目名和原 Compose 文件组合重新构建并创建服务。默认源码部署可执行：

```bash
docker compose stop release-updater
docker compose up -d --build --force-recreate --no-deps app egress-proxy release-updater
```

无需进入网页，也无需手工修改 `.env` 或数据卷。源码构建不再用旧的 `LEARNGRAPH_APP_VERSION` 覆盖构建版本；启动时以包内 `VERSION` 为准，遗留环境变量或恢复文件中的旧值会被纠正并记录警告。包内 `VERSION` 损坏仍会报错。使用发布镜像的部署需要拉取并重新创建包含修复的应用镜像与更新器；只拉取 Git 源码不会修改已有镜像。

更新器会在切换前，用无网络、无业务数据挂载的临时容器检查目标包的版本与配置能否加载。更新和回滚都按目标镜像同步运行版本，保留已有镜像选择文件中的其他部署配置。切换失败时恢复已保留的原镜像，并检查全部业务容器、应用就绪状态与主数据库身份；回滚沿用当前数据库，不恢复旧快照。

回滚或维护锁清理遇到错误后，后台每 15 秒检查待恢复任务，失败重试间隔从 15 秒逐步增加到最多 5 分钟，不需要重启更新器，也不受正式版检查周期或自动安装开关影响。恢复未完成时拒绝新更新；回滚失败时继续保留维护锁。更新器重启也会恢复未完成或之前失败的回滚。历史失败任务不会覆盖后续部署；若管理员已重建出同项目、同来源且业务就绪的健康服务，更新器核对配置哈希后归档过时的镜像选择，按失败结束旧任务并保留当前部署，不冒充回滚成功。

下载、构建、预检或备份在切换前失败时，原服务继续运行，后续检查周期可再尝试。只有实际切换后失败的版本会加入自动安装排除列表，避免把临时网络、Docker 或备份故障误记为坏版本。

1. 点击左上角版本标签（侧栏收起时为下载图标）。「立即更新」拉取正式版同名镜像，例如 `ghcr.io/sunnyboy-y/learngraph:v0.8.3`。
2. 如果仓库明确返回镜像缺失，更新器会解析官方 Release 标签的完整提交号。点击「构建并更新」并确认后，Docker BuildKit 从 GitHub 下载该提交并在本机构建，可能需要较多时间和磁盘空间。提交发生变化时需要重新检查。自动安装只拉取已发布镜像。
3. 下载或构建期间可继续使用。更新器检查来源、版本、部署拓扑和数据库兼容性，默认备份并校验主数据库，再切换应用与出网代理。切换会短暂中断连接，页面自动重连。健康检查失败时尝试按原镜像 ID 恢复。下载、构建或校验失败时保留原服务。
4. 进入「设置 → 关于 → 版本与更新 → 部署历史」可回退到保留的镜像。回退前会备份主库，回退后继续使用当前数据库并关闭自动安装。附件等文件请另行备份数据卷。

默认更新服务使用 Docker socket，拥有宿主机管理权限。应用通过内部网络和只读挂载的令牌访问。任务记录、备份和 `images.json` 位于 `updater-state` 卷。日常重启使用 `docker compose restart`。重新执行 `docker compose up` 会按部署目录的镜像配置重建。如需保留网页安装的镜像，先在更新完成后从运行中的默认更新器导出当前选择，每次重新部署前重新导出。

```bash
docker compose cp release-updater:/opt/learngraph/deploy/data/updater/images.json ./data/updater-images.json
docker compose -f docker-compose.yml -f ./data/updater-images.json up -d --no-build --pull never
```

下列两种配置供原有定制部署继续使用。请保留原部署的项目名、配置文件顺序和状态目录。桌面安装版和便携版见 [桌面更新](../desktop/README.md)。

### 既有 Linux 部署的独立状态目录

适用本机 rootful Docker Engine、默认 socket、公共镜像、未叠加其他配置的单实例。不要同时启动宿主更新器。只有独立 `release-updater` 需要新增 Docker socket 权限（相当于宿主机管理员），不向宿主机发布端口，业务容器只读获取令牌。请保护部署目录。将部署变量固定到项目根目录 `.env`，勿只在启动 shell 中设置。保持项目名、物理路径和 Compose 版本一致；配置哈希不一致时拒绝升级。已有 `docker-compose.update.json` 的部署请继续用方案二，避免遗漏现有镜像选择。

在原部署目录执行一次（先备份，确认 `.env`、应用与 sandboxd 镜像就绪）。不要在运行中的更新任务期间重新部署：

```bash
set -eu
test -f .env && test ! -e docker-compose.update.json || exit 1
export LG_DEPLOY_DIR="$(pwd -P)"
# 只在首次配置时创建；已有宿主更新器状态请勿改属主或覆盖。
test ! -e data/updater || exit 1
sudo install -d -m 0700 -o root -g root data/updater
dc() { sudo env LG_DEPLOY_DIR="$LG_DEPLOY_DIR" docker compose -f docker-compose.yml -f docker-compose.updater-service.yml "$@"; }
dc build release-updater
dc run --rm --no-deps release-updater --sidecar --init-only
dc up -d --no-build
```

服务启动时检查一次，此后每 20 分钟检查，即使网页关闭也继续。主库备份、令牌、任务历史和镜像选择保存在 `data/updater`；保护并定期备份该目录。首次切换后，重建栈时必须带上 `images.json`，不能使用默认 `docker compose up` 或宿主更新器的 `scripts/compose.mjs`：

```bash
sudo env LG_DEPLOY_DIR="$(pwd -P)" docker compose -f docker-compose.yml -f docker-compose.updater-service.yml -f data/updater/images.json up -d --no-build --pull never
```

### 使用宿主更新器的定制部署

更新器是运行在 Docker 宿主机上的独立 Python 3.10+ 进程，需要 Docker CLI 和支持 `up --wait` 的 Compose v2。首次使用时，在原部署目录执行：

```bash
python -m updater --init-only
node scripts/compose.mjs up -d --build
python -m updater --project-dir .
```

生产环境应使用 systemd 或 Windows 任务计划程序保持更新器运行。Windows 也可运行 `pwsh -File updater/install-windows.ps1` 安装登录启动项；Linux 可参考 [systemd 示例](../updater/learngraph-updater.service)。若部署使用额外 Compose 文件，启动更新器时使用 `--compose-file` 依次指定同一组文件。

更新器默认监听 `0.0.0.0:34116`，通过服务 token 认证；请用宿主机防火墙将访问范围限制在 Docker 网络，并保护 `data/updater/token`。升级前会备份数据库，切换后检查服务健康；失败时尝试恢复原镜像。附件仍需备份整个数据卷。

更新后，普通 Compose 命令需包含生成的镜像选择文件：

```bash
docker compose -f docker-compose.yml -f docker-compose.updater.yml -f docker-compose.update.json up -d --no-build --pull never
```

首次更新前该文件尚不存在。避免同时运行网页更新器和 `scripts/docker-update.sh`；更新器保留沙箱服务和 Compose 配置，部署协议变化需人工迁移。版本回退沿用当前数据库，提前确认备份和版本兼容性。

发布版本以根目录 `VERSION` 为准，Release tag 与该文件内容保持一致。Fork 可通过更新器的 `--repository` 和 `--image` 选项指定来源；私有仓库可设置 `LEARNGRAPH_UPDATE_GITHUB_TOKEN`，私有镜像需提前登录镜像仓库。
