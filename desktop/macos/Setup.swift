import AppKit

private let files = FileManager.default
private let identifier = "com.learngraph.desktop"
private let library = files.homeDirectoryForCurrentUser.appendingPathComponent("Library", isDirectory: true)
private let profile = library.appendingPathComponent("Application Support/LearnGraphDesktop", isDirectory: true)

private struct SetupError: LocalizedError {
  let errorDescription: String?
  init(_ message: String) { errorDescription = message }
}

private func alert(_ title: String, _ detail: String, _ buttons: String...) -> NSAlert {
  let dialog = NSAlert()
  dialog.messageText = title
  dialog.informativeText = detail
  for button in buttons { dialog.addButton(withTitle: button) }
  return dialog
}

private func choose(_ prompt: String, directory: Bool) -> URL? {
  let panel = NSOpenPanel()
  panel.directoryURL = URL(fileURLWithPath: "/Applications", isDirectory: true)
  panel.canChooseDirectories = directory
  panel.canCreateDirectories = directory
  panel.canChooseFiles = !directory
  panel.resolvesAliases = false
  panel.message = prompt
  return panel.runModal() == .OK ? panel.url : nil
}

private func isLearnGraph(_ url: URL) -> Bool {
  url.pathExtension == "app" &&
    (try? url.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == false &&
    Bundle(url: url)?.bundleIdentifier == identifier &&
    files.fileExists(atPath: url.appendingPathComponent("Contents/Resources/desktop-host/desktop_host.py").path)
}

private func validateTarget(_ url: URL) throws {
  let path = url.resolvingSymlinksInPath().path + "/"
  let data = profile.resolvingSymlinksInPath().path + "/"
  guard !path.hasPrefix(data), !data.hasPrefix(path),
        !files.fileExists(atPath: url.path) || isLearnGraph(url) else {
    throw SetupError("请选择独立的 LearnGraph 应用位置。")
  }
  let running = NSRunningApplication.runningApplications(withBundleIdentifier: identifier)
  guard !running.contains(where: { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }) else {
    throw SetupError("请先退出所有正在运行的 LearnGraph，再重试。")
  }
}

private func copyApplication(from source: URL, to staged: URL) throws {
  let progress = NSProgressIndicator(frame: NSRect(x: 0, y: 0, width: 280, height: 16))
  progress.isIndeterminate = true
  progress.startAnimation(nil)
  let dialog = alert("正在安装 LearnGraph…", staged.deletingLastPathComponent().path)
  dialog.accessoryView = progress
  dialog.addButton(withTitle: "安装中").isEnabled = false
  var result: Result<Void, Error>?
  DispatchQueue.global(qos: .userInitiated).async {
    let copy = Result { try FileManager.default.copyItem(at: source, to: staged) }
    DispatchQueue.main.async {
      result = copy
      NSApp.stopModal()
    }
  }
  dialog.runModal()
  guard let result else { throw SetupError("安装已中断。") }
  try result.get()
}

private func desktopAlias() throws -> URL {
  let desktop = try files.url(for: .desktopDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
  return desktop.appendingPathComponent("LearnGraph")
}

private func pointsToApplication(_ alias: URL, _ target: URL) -> Bool {
  guard let values = try? alias.resourceValues(forKeys: [.isAliasFileKey, .isSymbolicLinkKey]),
        values.isAliasFile == true, values.isSymbolicLink == false,
        let resolved = try? URL(resolvingAliasFileAt: alias, options: [.withoutUI, .withoutMounting]) else {
    return false
  }
  return resolved.resolvingSymlinksInPath().path == target.resolvingSymlinksInPath().path
}

private func createDesktopAlias(for target: URL) throws {
  let alias = try desktopAlias()
  if pointsToApplication(alias, target) { return }
  let bookmark = try target.bookmarkData(options: .suitableForBookmarkFile,
                                         includingResourceValuesForKeys: nil, relativeTo: nil)
  // Moving the staged alias into place fails safely if the name is already taken.
  let staged = alias.deletingLastPathComponent().appendingPathComponent(".LearnGraph-\(UUID().uuidString)")
  defer { try? files.removeItem(at: staged) }
  try URL.writeBookmarkData(bookmark, to: staged)
  try files.moveItem(at: staged, to: alias)
}

private func finishInstallation(_ target: URL) {
  let dialog = alert("LearnGraph 安装完成", target.path, "完成")
  let shortcut = NSButton(checkboxWithTitle: "创建桌面快捷方式（替身）", target: nil, action: nil)
  let launch = NSButton(checkboxWithTitle: "立即启动 LearnGraph", target: nil, action: nil)
  shortcut.state = .on
  launch.state = .on
  let choices = NSStackView(views: [shortcut, launch])
  choices.orientation = .vertical
  choices.alignment = .leading
  choices.spacing = 8
  choices.setFrameSize(choices.fittingSize)
  dialog.accessoryView = choices
  guard dialog.runModal() == .alertFirstButtonReturn else { return }
  if shortcut.state == .on {
    do { try createDesktopAlias(for: target) }
    catch { alert("无法创建桌面快捷方式", error.localizedDescription, "好").runModal() }
  }
  if launch.state == .on && !NSWorkspace.shared.open(target) {
    alert("无法立即启动 LearnGraph", "请从以下位置打开应用。\n\(target.path)", "好").runModal()
  }
}

private func install() throws {
  var source = Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("LearnGraph.app")
  // Gatekeeper may launch this helper from a translocated directory.
  if !isLearnGraph(source) {
    guard let picked = choose("请选择安装镜像中的 LearnGraph.app", directory: false) else { return }
    source = picked
  }
  guard isLearnGraph(source) else { throw SetupError("安装镜像中的应用不完整。") }
  guard let folder = choose("选择 LearnGraph 的安装目录，可选择其他磁盘。", directory: true) else { return }
  let target = folder.appendingPathComponent("LearnGraph.app", isDirectory: true)
  try validateTarget(target)
  let original = source.resolvingSymlinksInPath().path + "/"
  let destination = target.resolvingSymlinksInPath().path + "/"
  guard !destination.hasPrefix(original), !original.hasPrefix(destination) else {
    throw SetupError("请选择安装镜像以外的目录。")
  }
  let replacing = files.fileExists(atPath: target.path)
  let confirmation = alert(replacing ? "更新 LearnGraph？" : "安装 LearnGraph？",
    "程序\n\(target.path)\n\n用户数据\n\(profile.path)", "取消", replacing ? "更新" : "安装")
  guard confirmation.runModal() == .alertSecondButtonReturn else { return }

  // Stage on the destination volume so even an external drive needs only one copy.
  let staged = folder.appendingPathComponent(".LearnGraph-\(UUID().uuidString).app")
  defer { try? files.removeItem(at: staged) }
  try copyApplication(from: source, to: staged)
  try validateTarget(target)
  if replacing {
    _ = try files.replaceItemAt(target, withItemAt: staged, options: .usingNewMetadataOnly)
  } else {
    try files.moveItem(at: staged, to: target)
  }
  finishInstallation(target)
}

private func uninstall(_ target: URL) throws {
  guard isLearnGraph(target) else { throw SetupError("请选择已安装的 LearnGraph.app。") }
  let dialog = alert("卸载 LearnGraph？", "将应用移到废纸篓\n\(target.path)\n\n默认保留对话、笔记、附件、设置和本地工作区文件。\n\(profile.path)", "取消", "卸载")
  dialog.showsSuppressionButton = true
  dialog.suppressionButton?.title = "同时永久删除当前用户的本地数据"
  dialog.suppressionButton?.state = .off
  guard dialog.runModal() == .alertSecondButtonReturn else { return }
  let purge = dialog.suppressionButton?.state == .on
  if purge {
    let confirm = alert("永久删除所有本地数据？", "此操作无法撤销。\n\(profile.path)", "取消", "永久删除")
    confirm.alertStyle = .warning
    guard confirm.runModal() == .alertSecondButtonReturn else { return }
  }
  try validateTarget(target)
  var lock: Int32 = -1
  defer { if lock >= 0 { close(lock) } }
  if purge && files.fileExists(atPath: profile.path) {
    guard try profile.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == false else {
      throw SetupError("数据目录是链接，请手动检查该目录。")
    }
    let lockPath = profile.appendingPathComponent("desktop.lock").path
    lock = open(lockPath, O_RDWR | O_CREAT | O_NOFOLLOW, 0o600)
    guard lock >= 0, flock(lock, LOCK_EX | LOCK_NB) == 0 else {
      throw SetupError("工作区正在使用或无法访问，请稍后重试。")
    }
  }
  // Finder tracks aliases into the Trash, so resolve the destination first.
  let shortcut = try? desktopAlias()
  let owned = shortcut.map { pointsToApplication($0, target) } ?? false
  try files.trashItem(at: target, resultingItemURL: nil)
  if owned, let shortcut { try? files.trashItem(at: shortcut, resultingItemURL: nil) }
  if purge {
    let webData = ["WebKit", "Caches", "HTTPStorages"].map {
      library.appendingPathComponent("\($0)/\(identifier)", isDirectory: true)
    }
    let directories = (lock >= 0 ? [profile] : []) + webData
    for directory in directories where files.fileExists(atPath: directory.path) {
      do { try files.removeItem(at: directory) }
      catch { throw SetupError("应用已移到废纸篓，部分用户数据仍在 \(directory.path)\n\(error.localizedDescription)") }
    }
    UserDefaults.standard.removePersistentDomain(forName: identifier)
  }
  alert("卸载完成", purge ? "已清除本地工作区。" : "已保留用户数据。", "好").runModal()
}

let application = NSApplication.shared
application.setActivationPolicy(.regular)
application.activate(ignoringOtherApps: true)
do {
  if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--uninstall" {
    try uninstall(URL(fileURLWithPath: CommandLine.arguments[2]))
  } else {
    let action = alert("LearnGraph", "安装或更新应用，也可以卸载已安装的版本。", "安装或更新…", "卸载…", "取消")
    switch action.runModal() {
    case .alertFirstButtonReturn: try install()
    case .alertSecondButtonReturn:
      if let selected = choose("选择要卸载的 LearnGraph.app", directory: false) { try uninstall(selected) }
    default: break
    }
  }
} catch {
  alert("操作未完成", error.localizedDescription, "好").runModal()
}
