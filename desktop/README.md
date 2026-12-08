# LearnGraph Desktop (Windows x64)

这是独立的 Windows 单用户发行包，不是连接 Web 站点的客户端。桌面安装包与 Web 共用部分源码，但各自构建、启动、存储和升级。不需要手动启动 Web 服务、安装 Docker 或配置 sandboxd；不会使用原 Web 版本的数据库或地址。

## 使用

完整解压发行目录后双击 `learngraph.exe`，不要只复制 EXE。首次打开将自动创建本地工作区，无需注册。应用数据保存在 `%LOCALAPPDATA%/LearnGraphDesktop`，更换发行目录不会删除数据。Windows 需要 Microsoft Edge WebView2 Evergreen 运行时。外部 AI 模型仍需在桌面工作区单独配置；离线能打开和浏览本地数据，不代表在线模型离线可用。

工作区菜单的「打开本机终端」默认打开 Windows PowerShell，失败时回退到 CMD。终端以当前 Windows 用户权限运行，不是容器，也不自动执行聊天、网页、文档或模型提供的命令。Web 版本的 Docker 沙箱保持不变；桌面暂不提供依赖 Linux 沙箱的 Agent 工具。

服务仅监听 `127.0.0.1:18762`，端口占用时停止启动而非连到其他服务。没有窗口进程就没有后台常驻服务。启动故障查看该数据目录内的 `startup.log`。

## 构建与测试

在 Windows x64 安装 Flutter 3.50.2、Visual Studio C++ 桌面开发组件、Node.js 24 和 uv，运行：

```powershell
pwsh -NoProfile -File desktop/package-windows.ps1
```

发行文件位于脚本输出的 `desktop/build/standalone-…` 目录。脚本构建桌面界面、内置 React 静态资源与 FastAPI 服务，并附带锁定的 Python 依赖。WebView2 SDK 按原 CMake 校验固定版本。可以通过 `-PayloadOnly` 单独验证本地服务和依赖：

```powershell
python desktop/host/smoke_windows.py '<发行目录>/desktop-host'
```

发布前还要实测新 Windows 用户双击完整发行包、两次启动持久化、打开并退出终端，以及未安装 Docker 的机器。不以沙箱 Docker 冒烟测试代替桌面验收。
