# NAS：只安装 Docker 的完整部署

适用于运行 Linux x86_64 / amd64 容器的 NAS。主应用、出网代理、沙箱管理器、更新器和沙箱 Runner 均使用发布镜像，宿主机无需 Git、Python、Node.js 或 Docker Compose 插件。

## OCI Compose：直接从 GHCR 启动

如果宿主机已安装 Docker Compose **5.5.1 或更新版本**，可以直接使用同一公开 GHCR 包中的 OCI Compose 标签，无需下载源码、Compose 文件或 VERSION 文件。以下标签由 Docker deployment release 工作流在安装与更新兼容检查通过后发布；主应用镜像存在本身不代表 `-compose` 标签已就绪。

维护者可手动运行该工作流，填写已有正式版本并勾选 `reuse_images`，复用 GitHub 已构建的公开镜像。此模式仍执行完整匿名安装、Runner 初始化、OCI 升级/回滚和实际更新器验收；仅省去重复镜像构建。新 Release 默认构建全部配套镜像。

~~~sh
docker compose -p learngraph \
  -f oci://ghcr.io/sunnyboy-y/learngraph:v0.8.7-compose \
  up -d --no-build --wait --wait-timeout 600
~~~

默认只监听本机，访问 `http://127.0.0.1:18000` 注册首个管理员。默认启动 `app`、`egress-proxy`、`sandboxd` 和 `release-updater`；Runner 使用同版发布镜像，在「扩展中心 → 沙箱」初始化时拉取并检查。需要首次安装就自动检查 Runner 时，使用下方 Docker-only 安装器。

NAS 局域网访问可在一个固定部署目录创建 `.env`（替换为实际地址），并始终显式带上此文件。远程预览需要把独立的 HTTPS 域名反代到 NAS 的预览端口 `18001`，不能直接填写局域网 IP 的 HTTP 地址：

~~~dotenv
LEARNGRAPH_LISTEN_HOST=0.0.0.0
LEARNGRAPH_SUBAPP_PREVIEW_ORIGIN=https://preview.example.com
LEARNGRAPH_CORS_ORIGINS=["http://192.168.1.100:18000"]
~~~

~~~sh
docker compose --env-file .env -p learngraph \
  -f oci://ghcr.io/sunnyboy-y/learngraph:v0.8.7-compose \
  up -d --no-build --wait --wait-timeout 600
~~~

旧版 Compose 对 OCI 中的 Docker socket 挂载声明支持不一致；不要仅凭 `publish` 命令存在判断兼容。NAS 没有 Compose 插件时，继续使用下方安装器。

### OCI 部署的应用内更新与重启

管理员仍可在「设置 → 关于 → 版本与更新」更新应用或回滚。更新器使用镜像内置的同版 Compose 配置，并继承启动时的部署变量；升级及回滚不依赖宿主机的 OCI 缓存、源码或 VERSION 文件。项目身份、配置哈希、版本、数据库兼容与健康检查照常执行。既有源码部署与 Docker-only 安装器的更新方式保持兼容。

日常重启使用同一 OCI 引用和项目名的 `restart`。应用内更新只切换业务镜像；再次直接执行原 OCI 标签的 `up` 会重新选择该标签的初始版本。需要重新创建容器时，先从更新器导出当前镜像选择，再与**原 OCI 引用、原项目名、原环境文件**一起使用：

~~~sh
docker compose -p learngraph \
  -f oci://ghcr.io/sunnyboy-y/learngraph:v0.8.7-compose \
  cp release-updater:/opt/learngraph/deploy/data/updater/images.json ./updater-images.json

docker compose -p learngraph \
  -f oci://ghcr.io/sunnyboy-y/learngraph:v0.8.7-compose \
  -f ./updater-images.json up -d --no-build --pull never --wait
~~~

`images.json` 在首次应用内更新前尚不存在；此时直接使用初始安装命令。使用 `.env` 的部署，上述命令也要加 `--env-file .env`。不要在更新任务执行期间重新部署。保留数据卷与 updater-state；更换项目名会创建另一套数据卷。辅助组件或部署拓扑的跨版本迁移仍需管理员按发布说明操作。

## 仅有 Docker：容器内安装器

通过 SSH 登录 NAS，在用于保存部署配置的目录执行。将最后一行的 IP 替换为 NAS 的局域网 IP：

~~~sh
mkdir -p learngraph && cd learngraph
docker run --rm \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$PWD:$PWD" -w "$PWD" \
  --entrypoint python3 \
  ghcr.io/sunnyboy-y/learngraph:v0.8.7-updater \
  /opt/learngraph/install.py --host 192.168.1.100
~~~

完成后访问 `http://192.168.1.100:18000`，立即注册首个管理员账户。从其他设备预览子应用时，请在网页的沙箱设置中保存独立的 HTTPS 预览地址，覆盖安装器生成的局域网 HTTP 地址。首次安装会拉取 Runner 并实际检查 Python、Node.js 和 Chromium；只有检查成功才会显示安装完成。安装器会在当前目录保存 `docker-compose.yml`、`VERSION` 和 `.env`，数据保存在 Docker 命名卷。

端口冲突时，在最后一行追加 `--port 28000 --preview-port 28001`。下载失败后可原样重试；安装器拒绝覆盖已有的不同配置。此命令用于新安装，已有站点请继续使用原部署目录和应用内更新。

安装镜像临时访问 Docker socket，以启动配套服务。常驻业务容器 `app` 和 `egress-proxy` 不挂载该 socket。请保留部署配置并备份数据卷；不要使用删除数据卷的清理命令。

管理员可在应用「设置 → 关于 → 版本与更新」执行后续更新；沙箱页面可查看 Runner 就绪状态。公网部署另需反向代理和独立的子应用预览地址，见[部署与更新](deployment-and-updates.md)。
