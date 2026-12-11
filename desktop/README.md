# LearnGraph Desktop (Windows x64)

这是独立的 Windows 单用户发行包，不是连接 Web 站点的客户端。桌面安装包与 Web 共用部分源码，但各自构建、启动、存储和升级。不需要手动启动 Web 服务、安装 Docker 或配置 sandboxd；不会使用原 Web 版本的数据库或地址。

## 使用

运行 `LearnGraph-Setup-<版本>-x64.exe` 安装，在开始菜单打开 LearnGraph；也可使用免安装发行目录，完整解压后双击 `learngraph.exe`。首次打开将自动创建本地工作区，无需注册。应用数据保存在 `%LOCALAPPDATA%/LearnGraphDesktop`，更换发行目录不会删除数据。Windows 需要 Microsoft Edge WebView2 Evergreen 运行时。外部 AI 模型仍需在桌面工作区单独配置；离线能打开和浏览本地数据，不代表在线模型离线可用。

工作区菜单的「打开本机终端」默认打开 Windows PowerShell，失败时回退到 CMD。桌面 Agent 的本机工具仅支持预设的只读操作，执行前由 Windows 确认窗口展示要执行的命令和目录，逐次人工同意。终端以当前 Windows 用户权限运行，不是容器。Web 版本的 Docker 沙箱保持不变；桌面暂不提供依赖 Linux 沙箱的 Agent 工具。

服务仅监听 `127.0.0.1:18762`，端口占用时停止启动而非连到其他服务。没有窗口进程就没有后台常驻服务。启动故障查看该数据目录内的 `startup.log`。


## 安装、升级和卸载

- 安装只影响当前 Windows 用户，程序在 `%LOCALAPPDATA%\Programs\LearnGraphDesktop`。首次安装与后续覆盖升级使用同一个安装器入口；升级前先退出 LearnGraph。
- 程序文件先解包到暂存目录，成功后再切换，避免把新版文件与旧版混在一起。应用数据始终独立存放于 `%LOCALAPPDATA%\LearnGraphDesktop`，覆盖升级不会删除数据。升级前仍建议退出程序后备份该数据目录。
- Windows「已安装的应用」或程序目录中的 `Uninstall.exe` 可以卸载。卸载只移除程序、注册项与开始菜单快捷方式；再次安装仍可打开之前的数据。如需清空数据，先备份，再自行删除数据目录。
- 安装包没有代码签名时，Windows 可能显示未知发布者提示。公开分发前，应使用项目签名证书签名并公布 SHA-256。

使用同一份源码、不同构建入口：Windows 构建脚本编译 Flutter 外壳、React 与内置 Python/FastAPI，并将完整产物打成一个安装文件；Docker 部署仍使用同仓库的 Docker Compose 和 Docker 沙箱。以后更新时，只需重新运行桌面打包命令并发新版安装器，不需要在用户端安装源码构建工具。修改 React 或 Python 后也要重新打包，不能只替换启动器。

在构建机安装 NSIS 3.13，将其 `makensis` 放在 PATH，或用 `-Makensis` 指向编译器：

```powershell
pwsh -NoProfile -File desktop/build-installer.ps1
```

输出为 `desktop/build/LearnGraph-Setup-<版本>-x64.exe`。发布新版本时更新仓库 `VERSION`，也可用 `-BuildVersion` 覆盖安装器显示版本；已完成发行目录的重复封装可以传 `-Package`。升级回归用两个不同版本的 `-SmokeIdentity` 安装包及 `desktop/host/smoke_installer.py`，只会测试独立安装标识和测试数据。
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
