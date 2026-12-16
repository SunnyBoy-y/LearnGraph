import Cocoa
import FlutterMacOS

@main
class AppDelegate: FlutterAppDelegate {
  @IBAction func launchUninstaller(_ sender: Any?) {
    let app = Bundle.main.bundleURL
    let helper = Process()
    helper.executableURL = app.appendingPathComponent("Contents/Helpers/LearnGraphSetup")
    helper.arguments = ["--uninstall", app.path]
    do {
      try helper.run()
      NSApp.terminate(nil)
    } catch {
      NSAlert(error: error).runModal()
    }
  }

  override func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    return true
  }

  override func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
    return true
  }
}
