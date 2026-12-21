# NAS：只安装 Docker 的完整部署

适用于运行 Linux x86_64 / amd64 容器的 NAS。主应用、出网代理、沙箱管理器、更新器和沙箱 Runner 均使用发布镜像，宿主机无需 Git、Python、Node.js 或 Docker Compose 插件。

通过 SSH 登录 NAS，在用于保存部署配置的目录执行。将最后一行的 IP 替换为 NAS 的局域网 IP：

~~~sh
mkdir -p learngraph && cd learngraph
docker run --rm \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$PWD:$PWD" -w "$PWD" \
  --entrypoint python3 \
  ghcr.io/sunnyboy-y/learngraph:v0.8.5-updater \
  /opt/learngraph/install.py --host 192.168.1.100
~~~

完成后访问 `http://192.168.1.100:18000`，立即注册首个管理员账户。预览端口为 `18001`。首次安装会拉取 Runner 并实际检查 Python、Node.js 和 Chromium；只有检查成功才会显示安装完成。安装器会在当前目录保存 `docker-compose.yml`、`VERSION` 和 `.env`，数据保存在 Docker 命名卷。

端口冲突时，在最后一行追加 `--port 28000 --preview-port 28001`。下载失败后可原样重试；安装器拒绝覆盖已有的不同配置。此命令用于新安装，已有站点请继续使用原部署目录和应用内更新。

安装镜像临时访问 Docker socket，以启动配套服务。常驻业务容器 `app` 和 `egress-proxy` 不挂载该 socket。请保留部署配置并备份数据卷；不要使用删除数据卷的清理命令。

管理员可在应用「设置 → 关于 → 版本与更新」执行后续更新；沙箱页面可查看 Runner 就绪状态。公网部署另需反向代理和独立的子应用预览地址，见[部署与更新](deployment-and-updates.md)。
