import Cocoa
import FlutterMacOS
import WebKit

private final class WorkspaceMessageHandler: NSObject, WKScriptMessageHandler {
  weak var owner: MainFlutterWindow?

  init(owner: MainFlutterWindow) {
    self.owner = owner
  }

  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage
  ) {
    owner?.receivedWorkspaceMessage(message)
  }
}

/// Mirrors the Windows WorkspaceView contract: the local workspace is shown in a
/// native web view, only its own origin may replace the main document, startup
/// waits for the mounted UI, external links leave the app after confirmation,
/// and a failed load returns to Flutter.
class MainFlutterWindow: NSWindow {
  private var flutterViewController: FlutterViewController!
  private var channel: FlutterMethodChannel!
  private var workspaceView: WKWebView?
  private var workspaceURL: URL?
  private var workspaceVisible = false
  private var pendingOpen: FlutterResult?
  private var openingTimer: DispatchWorkItem?

  /// Keeps the workspace usable at 800x600 while letting large displays open wider.
  private static let minimumContentSize = NSSize(width: 800, height: 600)

  private static let readyScript = """
    (() => {
      if (window !== top || location.hostname !== '127.0.0.1') return;
      let done = false;
      let errorTimer;
      const finish = value => {
        if (done) return;
        done = true;
        clearTimeout(errorTimer);
        observer.disconnect();
        removeEventListener('error', onError, true);
        removeEventListener('unhandledrejection', onRejection);
        window.webkit.messageHandlers.learngraph.postMessage(value);
      };
      const inspect = () => {
        const failure = document.querySelector('[data-desktop-startup-error]');
        if (failure) {
          finish(failure.dataset.desktopStartupError === 'asset' ? 'lg:asset-error' : 'lg:script-error');
        } else if (document.documentElement?.dataset.desktopWorkspace === 'ready') {
          finish('lg:mounted');
        }
      };
      const onRejection = () => {
        if (!done && !errorTimer) errorTimer = setTimeout(() => finish('lg:script-error'), 1500);
      };
      const onError = e => {
        if (done) return;
        if (e.target instanceof HTMLScriptElement && e.target.type === 'module') finish('lg:asset-error');
        else if (e instanceof ErrorEvent) onRejection();
      };
      const observer = new MutationObserver(inspect);
      observer.observe(document, {childList:true, subtree:true, attributes:true,
        attributeFilter:['data-desktop-workspace', 'data-desktop-startup-error']});
      addEventListener('error', onError, true);
      addEventListener('unhandledrejection', onRejection);
      inspect();
    })();
  """

  override func awakeFromNib() {
    flutterViewController = FlutterViewController()
    let contentSize = Self.initialContentSize(for: NSScreen.main)
    self.contentViewController = flutterViewController
    self.contentMinSize = Self.minimumContentSize
    self.setContentSize(contentSize)
    self.center()

    RegisterGeneratedPlugins(registry: flutterViewController)
    channel = FlutterMethodChannel(
      name: "learngraph/desktop",
      binaryMessenger: flutterViewController.engine.binaryMessenger)
    channel.setMethodCallHandler { [weak self] call, result in
      guard let self else {
        result(FlutterError(code: "window_closed", message: "窗口已关闭。", details: nil))
        return
      }
      switch call.method {
      case "prepareWorkspace":
        self.prepareWorkspace(result: result)
      case "openWorkspace":
        self.openWorkspace(call.arguments, result: result)
      case "closeWorkspace":
        let pending = pendingOpen
        pendingOpen = nil
        closeWorkspace()
        pending?(FlutterError(code: "workspace_closed", message: "本地服务已停止。", details: nil))
        result(nil)
      default:
        result(FlutterMethodNotImplemented)
      }
    }

    super.awakeFromNib()
    DispatchQueue.main.async { [weak self] in self?.installWorkspaceMenu() }
  }

  private func installWorkspaceMenu() {
    guard let mainMenu = NSApp.mainMenu,
          !mainMenu.items.contains(where: { $0.title == "工作区" }) else { return }
    let workspaceItem = NSMenuItem(title: "工作区", action: nil, keyEquivalent: "")
    let menu = NSMenu(title: "工作区")
    let returnItem = menu.addItem(
      withTitle: "返回桌面首页", action: #selector(returnToConnectionAction(_:)), keyEquivalent: "")
    returnItem.target = self
    menu.addItem(.separator())
    for (title, action) in [
      ("后退", #selector(goBackAction(_:))),
      ("前进", #selector(goForwardAction(_:))),
      ("刷新工作区", #selector(reloadWorkspaceAction(_:))),
    ] {
      let item = menu.addItem(withTitle: title, action: action, keyEquivalent: "")
      item.target = self
    }
    menu.addItem(.separator())
    let terminalItem = menu.addItem(
      withTitle: "打开本机终端", action: #selector(openLocalTerminalAction(_:)), keyEquivalent: "")
    terminalItem.target = self
    workspaceItem.submenu = menu
    let index = mainMenu.items.firstIndex { $0.submenu?.title == "Window" } ?? mainMenu.items.count
    mainMenu.insertItem(workspaceItem, at: index)
  }

  /// Uses the current screen's visible area (menu bar and Dock excluded) so the
  /// first window is proportional to the display but never smaller than the old default.
  private static func initialContentSize(for screen: NSScreen?) -> NSSize {
    guard let visible = screen?.visibleFrame else {
      return NSSize(width: 1280, height: 800)
    }
    let width = min(visible.width, max(minimumContentSize.width, visible.width * 0.82))
    let height = min(visible.height, max(minimumContentSize.height, visible.height * 0.82))
    return NSSize(width: width.rounded(.down), height: height.rounded(.down))
  }

  // Flutter prepares the native view in parallel with starting Python. Keep it
  // offscreen until openWorkspace supplies the local launch URL.
  private func prepareWorkspace(result: FlutterResult) {
    guard workspaceView == nil else {
      result(FlutterError(code: "workspace_busy", message: "工作区已打开。", details: nil))
      return
    }
    let configuration = WKWebViewConfiguration()
    let controller = WKUserContentController()
    controller.addUserScript(WKUserScript(
      source: Self.readyScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    controller.add(WorkspaceMessageHandler(owner: self), name: "learngraph")
    configuration.userContentController = controller
    let view = WKWebView(frame: .zero, configuration: configuration)
    view.autoresizingMask = [.width, .height]
    view.navigationDelegate = self
    view.uiDelegate = self
    workspaceView = view
    workspaceVisible = false
    result(nil)
  }

  /// The same strict local launch-ticket shape the Flutter shell and Windows
  /// runner accept; no other URL can become the initial workspace document.
  private static func launchURL(_ value: String) -> URL? {
    guard let url = URL(string: value),
          url.scheme == "http", url.host == "127.0.0.1",
          url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
          let port = url.port, (1...65535).contains(port) else { return nil }
    let path = url.path
    let prefix = "/__desktop/start/"
    guard path.hasPrefix(prefix) else { return nil }
    let ticket = path.dropFirst(prefix.count)
    let allowed = ticket.unicodeScalars.allSatisfy { scalar in
      (scalar.value >= 48 && scalar.value <= 57)
        || (scalar.value >= 65 && scalar.value <= 90)
        || (scalar.value >= 97 && scalar.value <= 122)
        || scalar.value == 45 || scalar.value == 95
    }
    guard ticket.unicodeScalars.count == 43, allowed,
          value == "http://127.0.0.1:\(port)\(path)" else { return nil }
    return URL(string: "http://127.0.0.1:\(port)\(path)")
  }

  private static func isSafeExternalURL(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
          let host = url.host, !host.isEmpty,
          url.user == nil, url.password == nil else { return false }
    return true
  }

  private func openWorkspace(_ arguments: Any?, result: @escaping FlutterResult) {
    guard let view = workspaceView, let contentView = self.contentView else {
      result(FlutterError(code: "workspace_unavailable", message: "工作区尚未准备好，请重试。", details: nil))
      return
    }
    if workspaceURL != nil || pendingOpen != nil {
      result(FlutterError(code: "workspace_busy", message: "请先返回连接页，然后再打开其他工作区。", details: nil))
      return
    }
    guard let args = arguments as? [String: Any],
          let value = args["url"] as? String,
          let url = Self.launchURL(value)
    else {
      result(FlutterError(code: "invalid_url", message: "本地服务没有提供有效的启动凭据。", details: nil))
      return
    }
    workspaceURL = url
    workspaceVisible = false
    pendingOpen = result
    view.frame = contentView.bounds
    contentView.addSubview(view)
    let timer = DispatchWorkItem { [weak self, weak view] in
      guard let self, view === self.workspaceView, let pending = self.pendingOpen else { return }
      self.pendingOpen = nil
      self.closeWorkspace()
      pending(FlutterError(
        code: "workspace_timeout",
        message: "界面未在 60 秒内就绪。请检查程序文件是否完整。", details: nil))
    }
    openingTimer = timer
    DispatchQueue.main.asyncAfter(deadline: .now() + 60, execute: timer)
    view.load(URLRequest(url: url))
  }

  private func closeWorkspace() {
    openingTimer?.cancel()
    openingTimer = nil
    workspaceView?.configuration.userContentController.removeScriptMessageHandler(forName: "learngraph")
    workspaceView?.navigationDelegate = nil
    workspaceView?.uiDelegate = nil
    workspaceView?.stopLoading()
    workspaceView?.removeFromSuperview()
    workspaceView = nil
    workspaceURL = nil
    workspaceVisible = false
  }

  /// Only the launched origin may become the workspace document.
  private func isWorkspaceOrigin(_ url: URL) -> Bool {
    guard let workspaceURL else { return false }
    return url.scheme == workspaceURL.scheme
      && url.host == workspaceURL.host
      && url.port == workspaceURL.port
  }

  private func fail(_ message: String) {
    let wasOpening = pendingOpen != nil
    closeWorkspace()
    if wasOpening {
      let pending = pendingOpen
      pendingOpen = nil
      pending?(FlutterError(code: "workspace_failed", message: message, details: nil))
      return
    }
    channel.invokeMethod("workspaceClosed", arguments: nil)
    let alert = NSAlert()
    alert.messageText = "LearnGraph"
    alert.informativeText = message
    alert.alertStyle = .warning
    alert.addButton(withTitle: "好")
    if let window = flutterViewController.view.window {
      alert.beginSheetModal(for: window)
    } else {
      alert.runModal()
    }
  }

  private func offerExternalLink(_ url: URL) {
    guard Self.isSafeExternalURL(url) else { return }
    let alert = NSAlert()
    alert.messageText = "LearnGraph"
    alert.informativeText = "在默认浏览器中打开此外部链接？\n\n\(url.absoluteString)"
    alert.alertStyle = .informational
    alert.addButton(withTitle: "打开")
    alert.addButton(withTitle: "取消")
    if let window = flutterViewController.view.window {
      alert.beginSheetModal(for: window) { response in
        if response == .alertFirstButtonReturn { NSWorkspace.shared.open(url) }
      }
    } else if alert.runModal() == .alertFirstButtonReturn {
      NSWorkspace.shared.open(url)
    }
  }

  private func localTerminalWorkspace() -> URL? {
    let manager = FileManager.default
    let folder = Bundle.main.executableURL?.resolvingSymlinksInPath().deletingLastPathComponent()
    let root: URL
    if let folder,
       manager.fileExists(atPath: folder.appendingPathComponent("learngraph.portable").path) {
      root = folder.appendingPathComponent("LearnGraphData", isDirectory: true)
    } else {
      root = manager.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/LearnGraphDesktop", isDirectory: true)
    }
    let workspace = root.appendingPathComponent("terminal-workspace", isDirectory: true)
    do {
      try manager.createDirectory(at: workspace, withIntermediateDirectories: true)
      return workspace
    } catch {
      return nil
    }
  }

  private func showWarning(_ message: String) {
    let alert = NSAlert()
    alert.messageText = "LearnGraph"
    alert.informativeText = message
    alert.alertStyle = .warning
    alert.addButton(withTitle: "好")
    if let window = flutterViewController.view.window {
      alert.beginSheetModal(for: window)
    } else {
      alert.runModal()
    }
  }

  @objc private func returnToConnectionAction(_ sender: Any?) {
    guard workspaceView != nil else { return }
    let pending = pendingOpen
    pendingOpen = nil
    closeWorkspace()
    pending?(FlutterError(code: "workspace_cancelled", message: "已返回连接页。", details: nil))
    channel.invokeMethod("workspaceClosed", arguments: nil)
  }

  @objc private func goBackAction(_ sender: Any?) { workspaceView?.goBack() }
  @objc private func goForwardAction(_ sender: Any?) { workspaceView?.goForward() }
  @objc private func reloadWorkspaceAction(_ sender: Any?) { workspaceView?.reload() }

  @objc private func openLocalTerminalAction(_ sender: Any?) {
    guard let workspace = localTerminalWorkspace() else {
      showWarning("无法创建本机终端工作目录。")
      return
    }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    process.arguments = ["-a", "Terminal", workspace.path]
    do {
      try process.run()
    } catch {
      showWarning("无法打开终端。")
    }
  }

  override func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
    switch menuItem.action {
    case #selector(returnToConnectionAction(_:)):
      return workspaceVisible
    case #selector(goBackAction(_:)):
      return workspaceVisible && workspaceView?.canGoBack == true
    case #selector(goForwardAction(_:)):
      return workspaceVisible && workspaceView?.canGoForward == true
    case #selector(reloadWorkspaceAction(_:)):
      return workspaceVisible && workspaceView != nil
    default:
      return true
    }
  }

  fileprivate func receivedWorkspaceMessage(_ message: WKScriptMessage) {
    guard message.name == "learngraph",
          message.frameInfo.isMainFrame,
          let view = workspaceView, view === message.webView,
          let value = message.body as? String,
          let page = view.url ?? message.frameInfo.request.url,
          isWorkspaceOrigin(page) else { return }
    switch value {
    case "lg:mounted":
      guard workspaceVisible == false, pendingOpen != nil, page != workspaceURL else { return }
      openingTimer?.cancel()
      openingTimer = nil
      workspaceVisible = true
      let pending = pendingOpen
      pendingOpen = nil
      pending?(nil)
    case "lg:asset-error":
      fail("界面脚本加载失败。请完整解压或重新安装程序，并更新 WebKit。")
    case "lg:script-error":
      fail("页面初始化异常。请更新 WebKit 后重试。")
    default:
      break
    }
  }
}

extension MainFlutterWindow: WKNavigationDelegate {
  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    // Downloads (blob exports, Content-Disposition) must not replace the
    // workspace document; hand them to WKDownloadDelegate.
    if navigationAction.shouldPerformDownload {
      decisionHandler(.download)
      return
    }
    // Subframes carry document previews (blob: PDF/EPUB, data: images) and
    // embeds. Only the main document must stay on the launched origin.
    if navigationAction.targetFrame?.isMainFrame == false {
      decisionHandler(.allow)
      return
    }
    guard let url = navigationAction.request.url else {
      decisionHandler(.cancel)
      return
    }
    if isWorkspaceOrigin(url) {
      decisionHandler(.allow)
      return
    }
    // Blob and data documents belong to this workspace (previews, exports).
    // Allowing them lets WebKit hand real downloads to WKDownloadDelegate;
    // treating them as external links would block the download instead.
    if let scheme = url.scheme?.lowercased(), ["blob", "data"].contains(scheme) {
      decisionHandler(.allow)
      return
    }
    decisionHandler(.cancel)
    if !workspaceVisible {
      fail("服务器将工作区重定向到了其他来源或非网页地址。请直接连接最终的工作区地址。")
    } else if navigationAction.navigationType == .linkActivated, Self.isSafeExternalURL(url) {
      offerExternalLink(url)
    }
  }

  func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationResponse: WKNavigationResponse,
    decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
  ) {
    if navigationResponse.isForMainFrame,
       let http = navigationResponse.response as? HTTPURLResponse,
       http.statusCode >= 400 {
      decisionHandler(.cancel)
      fail("工作区服务器返回 HTTP \(http.statusCode)。请检查本地服务后重试。")
      return
    }
    decisionHandler(.allow)
  }

  func webView(
    _ webView: WKWebView,
    didFailProvisionalNavigation navigation: WKNavigation!,
    withError error: Error
  ) {
    if (error as NSError).code == NSURLErrorCancelled { return }
    fail("加载工作区失败（\(error.localizedDescription)）。请检查本地服务后重试。")
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    if (error as NSError).code == NSURLErrorCancelled { return }
    fail("工作区已断开（\(error.localizedDescription)）。请重新打开本地工作区。")
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    fail("工作区页面进程已退出。请重新打开本地工作区。")
  }
}

extension MainFlutterWindow: WKUIDelegate {
  func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    guard workspaceVisible, let url = navigationAction.request.url else { return nil }
    if isWorkspaceOrigin(url) {
      webView.load(URLRequest(url: url))
    } else if navigationAction.navigationType == .linkActivated, Self.isSafeExternalURL(url) {
      offerExternalLink(url)
    }
    return nil
  }

  /// The voice tutor records from the local workspace only; no other page can
  /// reach this view, and the call is refused for camera access.
  func webView(
    _ webView: WKWebView,
    requestMediaCapturePermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo,
    type: WKMediaCaptureType,
    decisionHandler: @escaping (WKPermissionDecision) -> Void
  ) {
    let trusted = origin.protocol == workspaceURL?.scheme
      && origin.host == workspaceURL?.host
      && origin.port == workspaceURL?.port
    decisionHandler(trusted && type == .microphone ? .grant : .deny)
  }
}

/// WebKit cancels a download unless a delegate picks its destination. The UI
/// exports through blob: links, so this saves them like a browser would.
extension MainFlutterWindow: WKDownloadDelegate {
  func webView(
    _ webView: WKWebView,
    navigationAction: WKNavigationAction,
    didBecome download: WKDownload
  ) {
    download.delegate = self
  }

  func webView(
    _ webView: WKWebView,
    navigationResponse: WKNavigationResponse,
    didBecome download: WKDownload
  ) {
    download.delegate = self
  }

  func download(
    _ download: WKDownload,
    decideDestinationUsing response: URLResponse,
    suggestedFilename: String,
    completionHandler: @escaping (URL?) -> Void
  ) {
    let panel = NSSavePanel()
    panel.nameFieldStringValue = suggestedFilename
    panel.canCreateDirectories = true
    panel.beginSheetModal(for: self) { result in
      completionHandler(result == .OK ? panel.url : nil)
    }
  }

  func download(
    _ download: WKDownload,
    didFailWithError error: Error,
    resumeData: Data?
  ) {
    showWarning("下载失败（\(error.localizedDescription)）。")
  }
}
