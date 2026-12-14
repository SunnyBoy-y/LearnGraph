# 部署与更新

## 首次设置管理员

新安装：保留默认的本机监听，打开 `http://127.0.0.1:18000` 注册。第一个成功注册的账户是系统管理员，之后注册的账户是普通用户。完成首次注册后再开放局域网访问或接入反向代理；提前对外开放会让其他访问者也能先注册。已有安装继续使用原账号。

## Docker 配置与备份

Docker Compose 首次启动会根据根目录 `.env.example` 生成 `.env`。默认 SQLite 数据库、上传文件、主密钥和沙箱状态保存在 Docker 数据卷；PostgreSQL 迁移后还需备份独立数据库卷。升级前先验证备份，避免使用 `docker compose down -v` 或 `docker volume prune` 删除数据。

```bash
LEARNGRAPH_EXPECTED_PROJECT=learngraph ./scripts/docker-update.sh --check
LEARNGRAPH_EXPECTED_PROJECT=learngraph ./scripts/docker-update.sh --backup-only
```

`LEARNGRAPH_EXPECTED_PROJECT` 要与实际 Compose 项目名一致。备份包含敏感恢复材料，应妥善保存。应用内全站备份与恢复说明见 [全站备份与恢复](../backend/SITE_BACKUP.md)。数据库迁移与容器拓扑见 [容器拓扑迁移](container-topology.md)。

已有独立数据卷备份时，日常兼容版本升级可使用快速模式：

```bash
LEARNGRAPH_EXPECTED_PROJECT=learngraph ./scripts/docker-update.sh --database-only
# 使用指定镜像时，在 --database-only 后加上镜像名和版本标签。
```

快速模式与网页更新一样，仍会创建并校验完整的主库备份；附件、记忆文件和沙箱状态留在原数据卷，不在本次升级中归档。普通命令行升级和 `--backup-only` 仍备份主库与数据卷，两种模式分别保留最近 `BACKUP_KEEP` 份备份。命令行升级在备份前拉取并核验目标镜像；目标镜像已健康运行时直接结束。

日常源码构建可使用 `docker compose build app`，复用上一次的依赖和运行时镜像层。只修改版本号不会重新安装系统依赖或重新打包前端。拉取发布镜像时，与本机已有镜像内容相同的层可直接复用。

局域网访问可在根目录 `.env` 中设置监听地址；交互式子应用的预览地址也需要让浏览器可访问：

```dotenv
LEARNGRAPH_LISTEN_HOST=0.0.0.0
LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN=http://<局域网IP>:18001
```

修改后执行 `docker compose up -d`。端口和其他配置见根目录 `.env.example` 与 `backend/.env.example`。

Docker 部署访问宿主机 Ollama 等服务时，可在宿主机运行 `node scripts/host-bridge.mjs`，并在生成的 `data/host-bridge/host-services/` 注册表中启用所需服务。公网访问需自行配置反向代理或内网穿透：主站使用 18000，交互式子应用预览使用 18001；源码模式对应 5173 和 8001。预览公网地址通过 `LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN` 配置。源码模式另需在 `frontend/.env` 配置 `LEARNGRAPH_PUBLIC_ORIGIN`。

## 应用内更新

系统管理员点击左上角版本标签（收起时为下载图标），可检查 GitHub Release、查看镜像通道、确认更新和查看进度。未装更新器时，管理页面运行期间约每 20 分钟只读检查官方正式版，不开放安装。配置下列任一更新器后，还可在「设置 → 关于 → 版本与更新」开启自动安装（默认关闭）、查看历史及回退。桌面安装版和便携版仅下载对应的 Windows 更新包，见 [桌面更新](../desktop/README.md)。

正式版使用原始 tag，例如 `v0.8` 对应 `ghcr.io/sunnyboy-y/learngraph:v0.8`。发现 Release 不代表镜像已推送。拉取出错时保持原服务，自动安装可在下一轮重试；标签、来源或兼容性校验失败需人工检查。镜像准备好后备份主库，切换应用与代理并检查健康，失败尝试恢复原镜像。单实例有短暂中断，不是零停机升级。首次使用必须先部署含此功能的应用；同版本重发不会触发更新。

### 方案一：栈内更新服务（原生 Linux，标准 Compose 栈）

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

### 方案二：宿主更新器（Windows Docker Desktop、Linux、定制部署）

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
