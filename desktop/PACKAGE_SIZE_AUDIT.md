# 桌面发行包体积审计（2026-12-26）

基准为 `desktop/build/native-updates-20261226` 中已验收的 0.8.6 候选。
本轮从这些 ZIP 恢复相同载荷，仅应用下述压缩/裁剪后重打包，不混入工作区其它功能修改。
新候选位于 `desktop/build/size-20261226/artifacts`，未发布 Release。
所有 MB 为十进制；ZIP 下载字节、解压文件总字节与文件数量分开统计。
上一轮 NSIS 从 zlib 改为 LZMA solid 的收益已包含在基准中，不重复计入。

## 实测结果

| 发行项 | 基准 | 本轮候选 | 减少 |
| --- | ---: | ---: | ---: |
| x64 安装 EXE | 161,433,744 B | 159,894,454 B | 1,539,290 B（0.95%） |
| x86 安装 EXE | 142,660,123 B | 141,137,990 B | 1,522,133 B（1.07%） |
| x64 便携 ZIP | 241,448,760 B | 238,336,859 B | 3,111,901 B（1.29%） |
| x86 便携 ZIP | 213,875,957 B | 210,768,753 B | 3,107,204 B（1.45%） |
| x64 ZIP 解压文件总大小 | 647,135,763 B | 631,957,267 B | 15,178,496 B |
| x86 ZIP 解压文件总大小 | 567,951,168 B | 552,859,551 B | 15,091,617 B |
| x64 文件数 | 13,101 | 12,632 | 469 |
| x86 文件数 | 13,676 | 13,207 | 469 |

## 已接入打包流程的优化

- 离线 Three.js：使用前端锁定依赖中的 esbuild，仅压缩暂存副本的空白和语法；关闭 tree shaking，保留标识符、反射名称、导出、模块路径、许可证、全部 addons、WASM 和着色器资源。484 个模块变小，整个 Three.js 目录由 15,784,953 B 减为 10,119,567 B，ZIP 中的对应成员由 3,818,585 B 减为 2,677,299 B。公共资源源目录未改写。
- MuPDF 编译资源：仅删除 `mupdf-devel` 中的 `.h` 和 Windows 链接器 `.lib`，保留 DLL/dylib、Python 绑定、许可证及未知新资源。x64 减少 6,196,032 B，x86 减少 6,119,080 B。
- 依赖测试目录：按明确名单去除 Crypto、greenlet、jsonschema、NumPy 等 wheel 中剩余的测试树，共 379 个文件；x64 减少 3,312,847 B，x86 减少 3,302,911 B。不按任意名称全局删除目录，保留 `pandas._testing`、`numpy.testing` 等运行时模块。
- Windows 和 Mac 打包均调用同一资源压缩器；前端 CI 和 Windows 两架构发行 CI 增加模块保留合同检查，Windows 产物额外附带 `.size.json` 体积归因报告。

补充测试曾捕获真实兼容性回归：仅使用语法压缩，即使不缩短变量名，也可能把具名函数/类表达式的 `.name` 改为变量名。实现已使用 `keepNames: true` 修复，并保留该回归断言；没有把测试改为接受错误名称。真实 Three.js 的 444 个公开导出、224 个函数/类名称与基准逐项一致，向量运算和几何体检查通过。

## 仍占体积的内容及处理边界

以下为本轮 x64 ZIP 中的压缩成员贡献，不是 NSIS solid 各组件的可加总贡献：

| 组件 | ZIP 内占用 | 保留原因 |
| --- | ---: | --- |
| Playwright | 42.66 MB | 包含 Node 和浏览器驱动；离线浏览器相关功能需要，不能直接删整个依赖 |
| 前端 assets | 31.36 MB | 编辑器、预览、语音等运行资源 |
| PyMuPDF | 17.32 MB | 去除编译资源后保留 PDF 运行能力 |
| Fluent Emoji | 15.81 MB | WebP 已压缩，已有聚合归档 |
| Code Trainer | 10.41 MB | 离线 Python 与 esbuild WASM |
| Babel | 10.00 MB | locale 数据，文件访问敏感，未盲目改成 Python ZIP |
| Flutter Windows 引擎 | 8.90 MB | 当前 x64 原生窗口外壳所需；替换外壳属于单独的架构变更 |

- 大型 WASM 未发现可直接剥离的调试段；保留 Pyodide 的动态链接段，不把功能段当作调试内容删除。
- 仍有内容重复的前端模块/封面副本。删除前必须处理各自引用路径与模块身份，不能只根据哈希删文件。NSIS 已使用 solid 压缩及重复数据优化，ZIP 的重复字节不等于 EXE 的可节省字节。
- 对同一基准载荷测试 ZIP level 9，相比现有 level 6 仅减少约 1.24 MB。更新器按 level 6 重建相同压缩字节，故本轮保留 level 6，未引入 ZIP_LZMA 或改变差分格式。
- 飞书 SDK 的内层 ZIP 改为 stored、交给外层统一压缩，可少下载约 3.35 MB，但安装后的 SDK 归档会增加约 14.85 MB。未采用这种以磁盘体积换下载体积的方案。
- 保留热导入的 Python 字节码、时区资源、发行 metadata、完整许可证、原生进度辅助程序和更新器。未使用 UPX 或移除二进制签名。

## 复核方法

```powershell
node --test desktop/compact_runtime.test.mjs
backend/.venv/Scripts/python.exe desktop/audit_payload.py <portable.zip> --output <size.json>
```

`audit_payload.py` 分别统计每个组件的原始字节、压缩成员字节、文件数和 ZIP 元数据开销，并用 SHA-256 复核重复文件。它读取 ZIP，不执行载荷。

本轮本地验证：

- 两架构分别重建 EXE/ZIP，四个产物的同名 SHA-256 sidecar 均重新计算核对通过；校验和、前后差值见候选目录的 `comparison.json`。
- 相关后端回归测试 x64/x86 各 29 通过；另有 2 项资源压缩合同通过。名称反射回归检查保留为阻断断言。
- 随包原生二进制检查：x64 231 个、x86 224 个；相比基准各减少的两个 `.pyd` 属于已裁剪的 greenlet 测试目录。
- 随包目标 Python 分别实际完成 PDF 文本读取/栅格化、Excel 写入读取、pandas.testing、NumPy 线性代数、Pillow/XML、greenlet、时区、飞书 SDK、Playwright driver 及 jsonschema/regex/tld 检查。
- 上述真实依赖检查已保留为 `desktop/host/smoke_payload.py`，Windows 按 32/64 位分别执行，Mac 两个架构各用自身 64 位 Python 执行，打包失败不能跳过。
- 两架构分别校验全部 21 个 Skills 资源树，并抽检原生 Skill/Python/Agent 执行和 PDF 合并；GUI 同意操作在 Skill 脚本中采用测试桩，不等同逐个 Skill 的完整交互验收。
- 两个实际便携 ZIP 均完成原生 GUI/WebGL、独立原生更新进程/进度窗口、程序切换和 GUI 重启，数据库哨兵、附件、便携身份、非程序文件与数据库备份均保留。升级输入是本地仅改版本号的 `0.8.6 → 0.8.7` ZIP 夹具，不是公网新发行版或网络下载验收。
- 不可变 ZIP 全量比对确认：除预期模块/manifest/便携卸载程序变化外，其余源文件和运行二进制保持一致。各有 43 个 stdlib `.pyc` 因重新暂存后的时间戳/源码路径而重新生成；已单独验证规范化源码路径后的 code object 与基准完全相等，不把缓存元数据变化当作功能回归。详情见候选上级目录的 `integrity.json`。
- actionlint、Bash/PowerShell 脚本语法、Git hygiene 和涉及文件的 diff 检查通过。Windows CI 已配置为上传新增体积报告，未执行推送或触发远端工作流。

本轮未测量新旧安装耗时、首启耗时或常驻内存，不把文件大小收益换算成这些性能收益。

Mac Intel `x86_64` 和 Apple Silicon `arm64` 仍为独立 CI 分支；保留 Intel 单独关闭 Impeller 的处理。当前 Windows 主机不能证明任一 Mac 架构的实际包体积、原生构建、签名公证或 GUI 升级结果。x86 Windows 验证运行于 WOW64，不能等同独立 32 位操作系统实测。远端 CI 尚未触发。
