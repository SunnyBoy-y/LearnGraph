# macOS 发行流程

这份文档给没有 Mac 的维护者用：构建、签名、公证、DMG 打包和 GitHub Release 上传都在 GitHub Actions 的 macOS runner 上完成。本地 ad-hoc 构建只用于测试，不用于公开分发。

## 结论

| 目标 | 需要什么 | 产物 |
|------|----------|------|
| 自己或测试者试用 | 任意 Mac 或 CI；不需要开发者账号 | `--ad-hoc` DMG，用户需手动放行 |
| 公开分发（推荐） | Apple Developer Program（约 $99/年） | Developer ID 签名 + 公证 + staple 的 DMG |
| Mac App Store | App Sandbox | 不可行：本项目为了原生 shell/目录明确关闭了沙盒 |

没有 Mac 也能完成公开分发：证书可以用 OpenSSL 在 Windows/Linux 上生成 CSR，构建和公证在 GitHub 的 macOS runner 上跑。仍然建议至少有一台 Mac 或测试者做首次启动验收。

## 一次性准备

### 1. Apple Developer Program

需要 Account Holder 或 Admin 角色。个人/组织账号都可以。

### 2. 创建 Developer ID Application 证书（没有 Mac 也可以）

在任意装有 OpenSSL 的机器上：

```bash
openssl genrsa -out developer-id.key 2048
openssl req -new -key developer-id.key -out developer-id.csr \
  -subj "/CN=LearnGraph Developer ID/O=LearnGraph/C=CN"
```

1. 打开 <https://developer.apple.com/account/resources/certificates/list>。
2. 点 `+`，选择 **Developer ID Application**，上传 `developer-id.csr`。
3. 下载生成的 `.cer`，转换并导出 `.p12`：

```bash
openssl x509 -inform DER -in developerid_application.cer -out developer-id.pem
openssl pkcs12 -export -inkey developer-id.key -in developer-id.pem \
  -out developer-id.p12 -name "Developer ID Application: Your Name (TEAMID)"
```

`-name` 建议写成证书的完整 Common Name。导出时会要求设置密码，这个密码就是 CI 里的 `APPLE_CERTIFICATE_PASSWORD`。

把 `.p12` 转成 base64，作为 `APPLE_CERTIFICATE_P12`：

```bash
base64 < developer-id.p12 | tr -d '\n' > developer-id.p12.b64
```

Windows PowerShell：

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("developer-id.p12"))
```

证书的完整名称可以这样确认：

```bash
openssl x509 -in developer-id.pem -noout -subject
# subject=... CN = Developer ID Application: Your Name (TEAMID)
```

CI 里的 `APPLE_SIGNING_IDENTITY` 就是 `Developer ID Application: Your Name (TEAMID)` 这一整串。

导出后删除 `developer-id.key` 和 `.p12` 的本地副本，或放进受保护的密码库；不要提交到仓库。

### 3. 公证凭据（二选一）

**推荐：App Store Connect API Key**

1. 打开 App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys。
2. 生成一个 Key，角色选 Developer 或 Admin。
3. 记下 **Key ID** 和 **Issuer ID**，下载 `.p8`（只能下载一次）。
4. base64 编码 `.p8`：

```bash
base64 < AuthKey_ABC123.p8 | tr -d '\n'
```

对应 secrets：

- `APPLE_API_KEY_ID`
- `APPLE_API_ISSUER_ID`
- `APPLE_API_PRIVATE_KEY`（`.p8` 的 base64）

**备选：Apple ID + App 专用密码**

1. <https://appleid.apple.com> → 登录与安全 → App 专用密码，生成一个。
2. 对应 secrets：
   - `APPLE_ID`
   - `APPLE_APP_PASSWORD`
   - `APPLE_TEAM_ID`

脚本优先使用 API Key；没有 `NOTARY_KEY_PATH` 时才用 Apple ID。

### 4. 写入 GitHub Secrets

仓库 Settings → Secrets and variables → Actions：

| Secret | 必填 | 说明 |
|--------|------|------|
| `APPLE_CERTIFICATE_P12` | 是 | Developer ID `.p12` 的 base64 |
| `APPLE_CERTIFICATE_PASSWORD` | 是 | 导出 `.p12` 时设置的密码 |
| `APPLE_SIGNING_IDENTITY` | 是 | `Developer ID Application: ... (TEAMID)` |
| `APPLE_API_KEY_ID` | API Key 方式 | App Store Connect Key ID |
| `APPLE_API_ISSUER_ID` | API Key 方式 | Issuer ID |
| `APPLE_API_PRIVATE_KEY` | API Key 方式 | `.p8` 的 base64 |
| `APPLE_ID` | Apple ID 方式 | 开发者账号邮箱 |
| `APPLE_APP_PASSWORD` | Apple ID 方式 | App 专用密码 |
| `APPLE_TEAM_ID` | Apple ID 方式 | Team ID |

`APPLE_CERTIFICATE_P12` 和 `APPLE_API_PRIVATE_KEY` 都是 base64 文本，不是文件路径。

## 运行发行

### 先验证流水线（不需要 Apple 账号）

Actions → **macOS release** → Run workflow：

- `ad_hoc` 勾选 `true`
- `ref` 留空
- `release_tag` 留空

它会构建一个 ad-hoc DMG，上传为 workflow artifact。这个 DMG 没有公证，用户首次打开需要到“系统设置 → 隐私与安全性 → 仍要打开”。

### 正式发行

**方式 A：手动**

Actions → **macOS release** → Run workflow：

- `ad_hoc` 保持 `false`
- `ref` 填分支、tag 或 SHA；留空则用当前分支
- `release_tag` 可选：仅限与构建提交一致的已有 Git 标签，缺少 Release 时自动创建。测试包仅保存为 artifact，已有附件不会被覆盖

**方式 B：推 tag**

```bash
git tag v0.8.2
git push origin v0.8.2
```

tag 必须以 `v` 开头，并且与根目录 `VERSION` 完全一致；不一致会在构建前失败。自动标签构建在缺少 Developer ID 证书或证书密码时生成临时签名的 Actions 测试附件。正式签名并通过公证后，工作流才会创建或复用同名 GitHub Release 并上传 DMG 和 `.sha256`。

### 流水线做了什么

1. 在 `macos-15`（Apple Silicon）和 `macos-15-intel`（Intel）上分别构建 React、Flutter 外壳、安装助手和内置 CPython/FastAPI。
2. `desktop/release-macos.sh` 用 Developer ID 对 `Contents` 下所有 Mach-O（CPython、`.so`、`.dylib`、Flutter framework）逐个签名，开启 hardened runtime 和 timestamp，最后签主 app。
3. 把 app 打成 zip，提交 Apple 公证；通过后 `stapler` 钉到 app 上。
4. 生成 DMG（含 `Applications` 快捷方式），签名、公证、staple。
5. 用 `codesign`、`spctl`、`stapler`、`hdiutil` 验证，输出 SHA-256。
6. 上传 artifact；tag 或指定 `release_tag` 时附加到 GitHub Release。
7. 无论成功失败都删除临时 keychain。

产物：`desktop/build/release/LearnGraph-<version>-macos-<arch>.dmg` 和同名 `.sha256`。

## 本地运行

有 Mac 时可以直接跑同一个脚本：

```bash
export MACOS_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)"
export NOTARY_KEY_PATH="$HOME/.appstoreconnect/private_keys/AuthKey_ABC123.p8"
export NOTARY_KEY_ID=ABC123
export NOTARY_ISSUER_ID=00000000-0000-0000-0000-000000000000
desktop/release-macos.sh --reuse-frontend
```

常用参数：

```bash
desktop/release-macos.sh --ad-hoc          # 无签名/公证测试包
desktop/release-macos.sh --skip-notarize   # 只签名，不公证（验证签名流程）
desktop/release-macos.sh --app path/to/LearnGraph.app --output /tmp/release
```

`--app` 会跳过构建，直接对已有 `.app` 签名和打包，适合调试签名问题。对正在运行的 app 操作前先退出应用，避免签名过程中读取到不一致的文件。

## 验收清单

在至少一台“没有构建过这个项目”的 Mac 上：

```bash
codesign --verify --deep --strict --verbose=2 /Applications/LearnGraph.app
spctl --assess --type execute --verbose=4 /Applications/LearnGraph.app
xcrun stapler validate /Applications/LearnGraph.app
spctl --assess --type open --context context:primary-signature --verbose=4 LearnGraph-*.dmg
xcrun stapler validate LearnGraph-*.dmg
hdiutil verify LearnGraph-*.dmg
shasum -a 256 -c LearnGraph-*.dmg.sha256
```

`.sha256` 里只写 DMG 文件名，下载到同一目录后可以直接校验。

打开 DMG 中的「LearnGraph 安装与卸载」，选择「安装或更新」并选取目标文件夹。工具会通过正在运行的应用、Launch Services 和常见安装目录识别旧版，默认定位原目录，提示替换程序并保留数据；确认后先暂存新版，再正常退出运行中的应用，必要时强制退出，并等待工作区锁释放后替换。安装完成页可分别勾选「创建桌面快捷方式（替身）」和「立即启动 LearnGraph」，两项默认勾选。后续更新直接在 LearnGraph 内下载、校验并点击「重启并更新」。首次启动确认：

- 不出现“无法验证开发者”；
- 工作区能打开，模型配置页可用；
- 新建项目能弹目录选择，文件树能读真实目录；
- 配好模型后能跑一条命令，例如 `uname -a`；
- 退出后再次启动，数据仍在 `~/Library/Application Support/LearnGraphDesktop`。

在独立测试账号中验证应用菜单的「退出并卸载 LearnGraph」和 DMG 中的卸载入口。默认卸载后重装应能读回测试工作区。勾选删除后取消二次确认应保留数据和应用，确认删除后应清除测试工作区。验证自定义目录中的其他文件仍在原位。

## 故障排查

**`errSecInternalComponent` / 签名失败**

本地运行时先解锁 keychain：

```bash
security unlock-keychain ~/Library/Keychains/login.keychain-db
```

CI 里由 workflow 创建独立 keychain 并设置 partition list；如果仍失败，检查 `.p12` 是否包含私钥和完整证书链。

**公证返回 `Invalid`**

```bash
xcrun notarytool log <submission-id> --key ... --key-id ... --issuer ...
```

常见原因：

- 嵌套 Mach-O 没有 Developer ID 签名（脚本会签，但自定义新增的二进制需要确认）；
- 没有 hardened runtime；
- 签名后又改了 bundle 内容；
- 证书不是 Developer ID Application。

**公证通过但 Gatekeeper 仍拒绝**

确认 `stapler validate` 通过；DMG 检查要用 `-t open --context context:primary-signature`，app 检查用 `-t execute`。如果用户拿到的是 zip 而不是 DMG，先解压再验证，不要把未 staple 的副本重新压缩分发。

**hardened runtime 下 Python/Flutter 崩溃**

先确认是 release 构建。仍崩溃时，可在 `desktop/macos/Runner/Release.entitlements` 增加：

```xml
<key>com.apple.security.cs.allow-jit</key>
<true/>
```

或（仅在确有需要时）：

```xml
<key>com.apple.security.cs.allow-unsigned-executable-memory</key>
<true/>
```

这会扩大运行时权限，改完必须重新签名、重新公证，并记录原因。

**CI 超时**

`macos-15` 标准 runner 是 3 vCPU/7 GB，首次构建 + 下载 600 MB 级 Python 依赖可能接近 60 分钟。可以：

- 保留 npm/uv/Flutter 缓存；
- 把 `timeout-minutes` 调到 90；
- 使用 `macos-15-xlarge`（Apple Silicon，更多 CPU，需要付费计划）。

**如何选包**

Intel Mac 和 x86_64 虚拟机选 `LearnGraph-<version>-macos-x86_64.dmg`，Apple 芯片 Mac 选 `LearnGraph-<version>-macos-arm64.dmg`。Actions 附件名包含架构和提交 SHA。每个构建任务都要在对应架构上启动应用并确认工作区可见。

如果能打开窗口却提示“无法运行内置 Python（86）”，请先核对 DMG 的架构。Flutter 外壳可能同时支持两种架构，内置 Python、原生扩展和安装助手按构建机架构打包。

## 边界

- **不能上架 Mac App Store**：上架要求 App Sandbox，而本项目为了原生 shell、项目目录和文件能力明确关闭了沙盒。只能走 Developer ID 直接分发。
- **没有 Mac 就没有 GUI 验收**：CI 能构建和公证，但真实窗口、目录选择、终端仍需要一台 Mac 或测试者。
- **应用内更新**：Intel 与 Apple Silicon 分别使用匹配架构的 DMG。发布时同时上传 `.dmg` 与同名 `.dmg.sha256`。更新器校验下载、Bundle ID、版本与既有签名团队，在同卷暂存后由独立进程替换和重启，保留数据目录；更新失败留在应用内重试，不回退浏览器。两个架构均需单独构建、签名校验和启动验收，Windows 上的模拟测试不能替代 Mac 原生结果。
- **Bundle ID** 当前是 `com.learngraph.desktop`。公开分发前确认它是团队自己的、不会与别的应用冲突；修改它不需要重新设计数据目录（数据路径由桌面壳固定）。
- **版本号**：根目录 `VERSION`（例如 `v0.8.2`）决定 DMG 文件名和 release tag；`desktop/pubspec.yaml` 的 `version`（例如 `0.8.2+1`）决定 app 内显示的版本。两者要一起更新。
- **费用**：Apple Developer Program 年费；GitHub Actions macOS runner 按账号套餐计费（公开仓库通常免费，私有仓库按分钟计）。
- **密钥安全**：workflow 只监听 tag 和手动触发，不会在 `pull_request` 上运行，fork 拿不到 secrets。不要把 `.p12`、`.p8` 或密码提交到仓库；泄露后立即在 Apple Developer / App Store Connect 吊销并轮换。

## 相关文件

- `desktop/package-macos.sh`：构建 app 和内置载荷（本地开发用）。
- `desktop/release-macos.sh`：签名、公证、DMG、校验（本地和 CI 共用）。
- `.github/workflows/macos-release.yml`：GitHub Actions 全流程。
- `desktop/macos/Runner/Release.entitlements`：当前为空（无沙盒、无额外权限）。
