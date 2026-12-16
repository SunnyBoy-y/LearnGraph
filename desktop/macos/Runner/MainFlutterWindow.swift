import Cocoa
import FlutterMacOS
import WebKit

/// Mirrors the Windows WorkspaceView contract: the local workspace is shown in a
/// native web view, only its own origin may replace the main document, external
/// links leave the app after confirmation, and a failed load returns to Flutter.
class MainFlutterWindow: NSWindow {
  private var flutterViewController: FlutterViewController!
  private var channel: FlutterMethodChannel!
  private var workspaceView: WKWebView?
  private var workspaceURL: URL?
  private var pendingOpen: FlutterResult?
  private var openingTimer: DispatchWorkItem?

  /// Keeps the workspace usable at 800x600 while letting large displays open wider.
  private static let minimumContentSize = NSSize(width: 800, height: 600)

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
    let view = WKWebView(frame: .zero)
    view.autoresizingMask = [.width, .height]
    view.navigationDelegate = self
    view.uiDelegate = self
    workspaceView = view
    result(nil)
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
          let url = URL(string: value),
          url.scheme == "http", url.host == "127.0.0.1", url.port != nil
    else {
      result(FlutterError(code: "invalid_url", message: "本地服务没有提供有效的启动凭据。", details: nil))
      return
    }
    workspaceURL = url
    pendingOpen = result
    view.frame = contentView.bounds
    contentView.addSubview(view)
    let timer = DispatchWorkItem { [weak self, weak view] in
      guard let self, view === self.workspaceView, let pending = self.pendingOpen else { return }
      self.pendingOpen = nil
      self.closeWorkspace()
      pending(FlutterError(code: "workspace_timeout", message: "打开本地工作区超时，请重试。", details: nil))
    }
    openingTimer = timer
    DispatchQueue.main.asyncAfter(deadline: .now() + 30, execute: timer)
    view.load(URLRequest(url: url))
  }

  private func closeWorkspace() {
    openingTimer?.cancel()
    openingTimer = nil
    workspaceView?.navigationDelegate = nil
    workspaceView?.uiDelegate = nil
    workspaceView?.stopLoading()
    workspaceView?.removeFromSuperview()
    workspaceView = nil
    workspaceURL = nil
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
    if navigationAction.navigationType == .linkActivated {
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

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    // The ticket page runs location.replace('/'). Only the resulting workspace
    // document completes startup, even if WebKit finishes the ticket page first.
    guard webView === workspaceView, let pending = pendingOpen,
          let url = webView.url, isWorkspaceOrigin(url), url != workspaceURL else { return }
    openingTimer?.cancel()
    openingTimer = nil
    pendingOpen = nil
    pending(nil)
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
    guard let url = navigationAction.request.url else { return nil }
    if isWorkspaceOrigin(url) {
      webView.load(URLRequest(url: url))
    } else if navigationAction.navigationType == .linkActivated {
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
    let alert = NSAlert()
    alert.messageText = "LearnGraph"
    alert.informativeText = "下载失败（\(error.localizedDescription)）。"
    alert.alertStyle = .warning
    alert.addButton(withTitle: "好")
    alert.beginSheetModal(for: self)
  }
}
