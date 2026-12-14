#include "flutter_window.h"

#include <flutter/standard_method_codec.h>

#include <filesystem>
#include <shellapi.h>
#include <shlobj.h>
#include <limits>
#include <utility>

#include "flutter/generated_plugin_registrant.h"
#include "resource.h"
#include "desktop_storage.h"
#include "utils.h"

namespace {
constexpr UINT_PTR kOpeningTimer = 0x4c47;
constexpr UINT kOpeningTimeoutMs = 60000;
constexpr UINT kTrayEvent = WM_APP + 45;
const UINT kTaskbarCreated = RegisterWindowMessageW(L"TaskbarCreated");

bool UpdateTray(HWND hwnd, DWORD action) {
  NOTIFYICONDATAW icon{};
  icon.cbSize = sizeof(icon);
  icon.hWnd = hwnd;
  icon.uID = 1;
  icon.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
  icon.uCallbackMessage = kTrayEvent;
  icon.hIcon = LoadIconW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(IDI_APP_ICON));
  wcscpy_s(icon.szTip, L"LearnGraph");
  return Shell_NotifyIconW(action, &icon) != FALSE;
}

void RestoreWindow(HWND hwnd) {
  ShowWindow(hwnd, IsIconic(hwnd) ? SW_RESTORE : SW_SHOW);
  SetForegroundWindow(hwnd);
}

void ShowTrayMenu(HWND hwnd) {
  POINT pos{};
  if (!GetCursorPos(&pos)) return;
  HMENU menu = CreatePopupMenu();
  if (!menu) return;
  constexpr UINT open = 1, quit = 2;
  AppendMenuW(menu, MF_STRING, open, L"打开 LearnGraph(&O)");
  AppendMenuW(menu, MF_STRING, quit, L"退出 LearnGraph(&X)");
  SetForegroundWindow(hwnd);
  const int choice = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
                                    pos.x, pos.y, 0, hwnd, nullptr);
  DestroyMenu(menu);
  PostMessageW(hwnd, WM_NULL, 0, 0);
  if (choice == open) RestoreWindow(hwnd);
  if (choice == quit) PostMessageW(hwnd, WM_CLOSE, 0, 0);
}

bool DesktopLaunchUrl(const std::wstring& value) {
  const std::wstring authority = L"http://127.0.0.1:";
  if (value.compare(0, authority.size(), authority) != 0) return false;
  const size_t slash = value.find(L'/', authority.size());
  if (slash == std::wstring::npos) return false;
  const auto port_text = value.substr(authority.size(), slash - authority.size());
  if (port_text.empty() || port_text.size() > 5 || port_text.front() == L'0') return false;
  unsigned int port = 0;
  for (wchar_t ch : port_text) {
    if (ch < L'0' || ch > L'9') return false;
    port = port * 10 + static_cast<unsigned int>(ch - L'0');
  }
  if (!port || port > 65535) return false;
  const std::wstring path = L"/__desktop/start/";
  if (value.compare(slash, path.size(), path) != 0 || value.size() != slash + path.size() + 43) return false;
  for (wchar_t ch : value.substr(slash + path.size())) {
    if (!((ch >= L'a' && ch <= L'z') || (ch >= L'A' && ch <= L'Z') ||
          (ch >= L'0' && ch <= L'9') || ch == L'-' || ch == L'_')) return false;
  }
  return true;
}

void OpenLocalTerminal(HWND owner) {
  wchar_t system[MAX_PATH]{};
  const auto copied = GetSystemDirectoryW(system, MAX_PATH);
  if (!copied || copied >= MAX_PATH) return;
  PWSTR data = nullptr;
  std::filesystem::path work;
  const auto portable = PortableDataRoot();
  if (!portable.empty()) {
    work = portable / L"terminal-workspace";
  } else if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &data))) {
    work = std::filesystem::path(data) / L"LearnGraphDesktop" / L"terminal-workspace";
    CoTaskMemFree(data);
  }
  std::error_code error;
  if (!work.empty()) std::filesystem::create_directories(work, error);
  if (work.empty() || error || !std::filesystem::is_directory(work, error)) {
    MessageBoxW(owner, L"无法创建本机终端工作目录。", L"LearnGraph", MB_OK | MB_ICONERROR);
    return;
  }
  const wchar_t* cwd = work.c_str();
  const auto powershell = std::filesystem::path(system) / L"WindowsPowerShell" / L"v1.0" / L"powershell.exe";
  const auto command = std::filesystem::path(system) / L"cmd.exe";
  auto result = ShellExecuteW(owner, L"open", powershell.c_str(), L"-NoLogo -NoProfile", cwd, SW_SHOWNORMAL);
  if (reinterpret_cast<INT_PTR>(result) <= 32) {
    result = ShellExecuteW(owner, L"open", command.c_str(), L"/D", cwd, SW_SHOWNORMAL);
  }
  if (reinterpret_cast<INT_PTR>(result) <= 32) {
    MessageBoxW(owner, L"无法打开 PowerShell 或 CMD。", L"LearnGraph", MB_OK | MB_ICONERROR);
  }
}

std::wstring DecodeUtf8(const std::string& input) {
  if (input.empty() || input.size() > static_cast<size_t>(std::numeric_limits<int>::max())) return {};
  const int size = static_cast<int>(input.size());
  int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), size, nullptr, 0);
  if (!length) return {};
  std::wstring output(length, L'\0');
  if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), size, output.data(), length) != length) return {};
  return output;
}
}  // namespace

FlutterWindow::FlutterWindow(const flutter::DartProject& project) : project_(project) {}
FlutterWindow::~FlutterWindow() { OnDestroy(); }

bool FlutterWindow::OnCreate() {
  if (!Win32Window::OnCreate()) return false;
  HMENU menu = GetSystemMenu(GetHandle(), FALSE);
  if (menu) {
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING, IDM_CONNECTION, L"返回桌面首页(&H)");
    AppendMenuW(menu, MF_STRING, IDM_BACK, L"后退(&B)");
    AppendMenuW(menu, MF_STRING, IDM_FORWARD, L"前进(&F)");
    AppendMenuW(menu, MF_STRING, IDM_RELOAD, L"刷新工作区(&R)");
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING, IDM_TERMINAL, L"打开本机终端(&T)");
  }
  RECT frame = GetClientArea();
  flutter_controller_ = std::make_unique<flutter::FlutterViewController>(frame.right, frame.bottom, project_);
  if (!flutter_controller_->engine() || !flutter_controller_->view()) return false;
  auto engine = flutter_controller_->engine();
  RegisterPlugins(engine);
  channel_ = std::make_unique<flutter::MethodChannel<Value>>(
      engine->messenger(), "learngraph/desktop", &flutter::StandardMethodCodec::GetInstance());
  channel_->SetMethodCallHandler([this](const auto& call, auto result) {
    HandleMethod(call, std::move(result));
  });
  SetChildContent(flutter_controller_->view()->GetNativeWindow());
  engine->SetNextFrameCallback([this]() { Show(); });
  UpdateTray(GetHandle(), NIM_ADD);
  flutter_controller_->ForceRedraw();
  return true;
}

void FlutterWindow::HandleMethod(const flutter::MethodCall<Value>& call, std::unique_ptr<Result> result) {
  if (call.method_name() == "closeWorkspace") {
    ReturnToConnection("workspace_closed", "本地服务已停止。", false);
    result->Success();
    return;
  }
  if (call.method_name() == "prepareWorkspace") {
    if (workspace_) {
      result->Error("workspace_busy", "工作区已打开。");
      return;
    }
    opening_ = std::move(result);
    workspace_ = std::make_shared<WorkspaceView>(GetHandle(), ++generation_);
    SetTimer(GetHandle(), kOpeningTimer, kOpeningTimeoutMs, nullptr);
    workspace_->Start();
    return;
  }
  if (call.method_name() != "openWorkspace") {
    result->NotImplemented();
    return;
  }
  if (!workspace_ || opening_ || workspace_->visible() || !workspace_->error().empty()) {
    result->Error("workspace_unavailable", "工作区尚未准备好，请重试。");
    return;
  }
  const auto* args = std::get_if<flutter::EncodableMap>(call.arguments());
  std::optional<WebUrl> url;
  if (args) {
    const auto found = args->find(Value("url"));
    if (found != args->end()) {
      if (auto text = std::get_if<std::string>(&found->second)) {
        const auto candidate = DecodeUtf8(*text);
        if (DesktopLaunchUrl(candidate)) url = WebUrl::Parse(candidate);
      }
    }
  }
  if (!url) {
    result->Error("invalid_url", "本地服务没有提供有效的启动凭据。");
    return;
  }
  opening_ = std::move(result);
  SetTimer(GetHandle(), kOpeningTimer, kOpeningTimeoutMs, nullptr);
  workspace_->Navigate(std::move(*url));
}

void FlutterWindow::ReturnToConnection(const char* code, const std::string& message, bool notify) {
  if (!workspace_) return;
  if (GetHandle()) KillTimer(GetHandle(), kOpeningTimer);
  workspace_->Close();
  workspace_.reset();
  if (flutter_controller_ && GetHandle()) {
    HWND flutter = flutter_controller_->view()->GetNativeWindow();
    ShowWindow(flutter, SW_SHOW);
    SetFocus(flutter);
  }
  if (opening_) {
    auto pending = std::move(opening_);
    pending->Error(code, message);
  }
  if (notify && channel_) channel_->InvokeMethod("workspaceClosed", nullptr);
}

void FlutterWindow::OnDestroy() {
  ReturnToConnection("window_closed", "窗口已关闭。", false);
  if (channel_) channel_->SetMethodCallHandler(nullptr);
  channel_.reset();
  flutter_controller_.reset();
  Win32Window::OnDestroy();
}

void FlutterWindow::UpdateMenu(HMENU menu) {
  auto enable = [menu](UINT command, bool enabled) {
    EnableMenuItem(menu, command, MF_BYCOMMAND | (enabled ? MF_ENABLED : MF_GRAYED));
  };
  enable(IDM_CONNECTION, workspace_ && workspace_->visible());
  enable(IDM_BACK, workspace_ && workspace_->CanGoBack());
  enable(IDM_FORWARD, workspace_ && workspace_->CanGoForward());
  enable(IDM_RELOAD, workspace_ && workspace_->visible());
}

LRESULT FlutterWindow::MessageHandler(HWND hwnd, UINT message, WPARAM wparam, LPARAM lparam) noexcept {
  if (message == WM_DESTROY) UpdateTray(hwnd, NIM_DELETE);
  if (kTaskbarCreated && message == kTaskbarCreated) {
    if (!UpdateTray(hwnd, NIM_ADD) && !UpdateTray(hwnd, NIM_MODIFY) && !IsWindowVisible(hwnd)) {
      RestoreWindow(hwnd);
    }
    return 0;
  }
  // Only intercept user closes. Direct WM_CLOSE still exits for updates and tray Quit.
  if (message == WM_SYSCOMMAND && (wparam & 0xfff0) == SC_CLOSE) {
    if (UpdateTray(hwnd, NIM_MODIFY) || UpdateTray(hwnd, NIM_ADD)) {
      ShowWindow(hwnd, SW_HIDE);
    } else {
      ShowWindow(hwnd, SW_MINIMIZE);
    }
    return 0;
  }
  if (message == kTrayEvent && wparam == 1) {
    if (lparam == WM_LBUTTONUP || lparam == NIN_KEYSELECT) RestoreWindow(hwnd);
    if (lparam == WM_RBUTTONUP) ShowTrayMenu(hwnd);
    return 0;
  }
  if (message == WorkspaceView::kPrepared || message == WorkspaceView::kReady || message == WorkspaceView::kFailed ||
      message == WorkspaceView::kExternalLink) {
    if (!workspace_ || workspace_->generation() != wparam) return 0;
    if (message == WorkspaceView::kPrepared && opening_ && workspace_->error().empty()) {
      KillTimer(hwnd, kOpeningTimer);
      auto pending = std::move(opening_);
      pending->Success();
    } else if (message == WorkspaceView::kReady && opening_ && workspace_->error().empty()) {
      if (FAILED(workspace_->Show())) {
        ReturnToConnection("workspace_failed", "显示工作区失败，请重新连接。", false);
      } else {
        ShowWindow(flutter_controller_->view()->GetNativeWindow(), SW_HIDE);
        KillTimer(hwnd, kOpeningTimer);
        auto pending = std::move(opening_);
        pending->Success();
      }
    } else if (message == WorkspaceView::kFailed) {
      const auto error = workspace_->error();
      const bool was_open = !opening_;
      ReturnToConnection("workspace_failed", Utf8FromUtf16(error.c_str()), was_open);
      if (was_open) MessageBoxW(hwnd, error.c_str(), L"LearnGraph", MB_OK | MB_ICONERROR);
    } else if (message == WorkspaceView::kExternalLink) {
      workspace_->ConfirmExternalLink();
    }
    return 0;
  }
  if (message == WM_TIMER && wparam == kOpeningTimer) {
    if (opening_) ReturnToConnection("workspace_timeout", "界面未在 60 秒内就绪。请检查 WebView2 运行时和程序文件是否完整。", false);
    return 0;
  }
  if ((message == WM_COMMAND && !lparam) || message == WM_SYSCOMMAND) {
    const UINT command = message == WM_SYSCOMMAND ? (wparam & 0xfff0) : LOWORD(wparam);
    switch (command) {
      case IDM_CONNECTION: ReturnToConnection("workspace_cancelled", "已返回连接页。", true); return 0;
      case IDM_BACK: if (workspace_) workspace_->GoBack(); return 0;
      case IDM_FORWARD: if (workspace_) workspace_->GoForward(); return 0;
      case IDM_RELOAD: if (workspace_) workspace_->Reload(); return 0;
      case IDM_TERMINAL: OpenLocalTerminal(hwnd); return 0;
    }
  }
  if (message == WM_INITMENUPOPUP) UpdateMenu(reinterpret_cast<HMENU>(wparam));
  if (workspace_) {
    if (message == WM_SIZE) workspace_->Resize();
    if (message == WM_MOVE || message == WM_DPICHANGED) workspace_->Moved();
    if (message == WM_ACTIVATE && workspace_->visible()) {
      if (LOWORD(wparam) != WA_INACTIVE) workspace_->Focus();
      return 0;
    }
  }
  if (flutter_controller_) {
    auto result = flutter_controller_->HandleTopLevelWindowProc(hwnd, message, wparam, lparam);
    if (result) return *result;
    if (message == WM_FONTCHANGE) flutter_controller_->engine()->ReloadSystemFonts();
  }
  return Win32Window::MessageHandler(hwnd, message, wparam, lparam);
}
