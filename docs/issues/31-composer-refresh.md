# Issue #31：发送后刷新恢复旧输入

## 原因与修复

聊天草稿同时使用同步 localStorage 和异步 IndexedDB。刷新会销毁内存状态；恢复时不能让迟到的 IndexedDB 文字覆盖已经同步保存的空草稿或下一条新草稿。恢复逻辑之前虽然注释声明 JSON 中的文字优先，实际上仍会用磁盘中的同字段覆盖它。

共享的 composer-session-state 现在保留同步恢复的普通字段，包括明确的空字符串、空数组和 null。IndexedDB 仍负责附件二进制及发送队列；同步记录已明确清空的附件不会重新出现。同步存储不可用时仍可从 IndexedDB 恢复完整草稿。

新会话转成真实会话时，以可见草稿为准，避免目标会话的 hook 默认值覆盖下一条输入；同时使源、目标的迟到读取失效，并让保存版本严格递增，避免同毫秒内迁移造成版本回退。

## 各发行方式代码检查

| 版本 | 实际入口 | 修复覆盖方式 |
| --- | --- | --- |
| Web / Docker | Dockerfile 构建 frontend/src | 共享 React 草稿存储 |
| Windows 安装版 | desktop/package-windows.ps1，desktop 模式前端构建 | 同一共享草稿存储 |
| Windows 便携版 | 同一 Windows 打包脚本，追加 Portable | 同一共享草稿存储；数据目录差异不另建发送实现 |
| macOS 桌面版 | desktop/package-macos.sh，desktop 模式前端构建 | 同一共享草稿存储 |
| 当前 Android WebShell | WebShellNav → WebAppScreen → 所选服务端页面 | 更新服务端共享前端；WebAssetCache 缓存带内容哈希的公共资源，不替换聊天逻辑 |
| 历史移动端产物 | mobile/android 中残留的生成资源、既有 APK | 未手工改写生成文件或既有二进制；这些旧产物不等同于已修复发行包 |

普通 API、ACP、侧栏及 Teach Back 中使用共享草稿存储的入口均在检查范围内。此次没有修改原生壳层、接口或页面布局。

## 验证

- 修复前，新增回归测试中两项分别复现同步空草稿被覆盖、迁移后的下一条草稿被旧读取覆盖。
- 修复后，两批测试分别为 52/52、67/67，去除重复的 5 项持久化测试，共 114 个不同测试通过。覆盖草稿迁移、附件和队列恢复、输入法、完整聊天、侧栏、ACP 及 Teach Back。
- TypeScript 检查通过；Web 与 desktop 模式的前端构建通过。构建保留现有的大分块提示。
- 浏览器脚本使用本机 Edge，运行真实 ChatCanvasPage 和浏览器存储，模拟接口与模型流。四个场景覆盖 1440px / 390px、新建 / 已有会话、空草稿 / 下一条新草稿。实际 reload 前注入旧 IndexedDB 快照；刷新后文字符合预期，流式消息正常回放，发送计数仍为 1，无页面异常或横向溢出。
- 证据：artifacts/issue31/results.json 及同目录截图。

从 frontend 目录运行浏览器验证：

    node scripts/verify-composer-refresh.mjs

开发预览路径：/scripts/fixtures/composer-refresh.html。预览明确标识接口与模型为测试数据；它不是线上部署或打包应用的实机验收。

未重新生成 EXE、ZIP、DMG、APK，未部署服务端，未提交或推送 Git。
