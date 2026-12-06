#include "flutter_window.h"

#include <flutter/standard_method_codec.h>

#include <limits>
#include <utility>

#include "flutter/generated_plugin_registrant.h"
#include "resource.h"
#include "utils.h"

namespace {
constexpr UINT_PTR kOpeningTimer = 0x4c47;
constexpr UINT kOpeningTimeoutMs = 60000;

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
  flutter_controller_->ForceRedraw();
  return true;
}

void FlutterWindow::HandleMethod(const flutter::MethodCall<Value>& call, std::unique_ptr<Result> result) {
  if (call.method_name() != "openWorkspace") {
    result->NotImplemented();
    return;
  }
  if (workspace_) {
    result->Error("workspace_busy", "请先返回连接页，然后再打开其他工作区。");
    return;
  }
  const auto* args = std::get_if<flutter::EncodableMap>(call.arguments());
  std::optional<WebUrl> url;
  if (args) {
    const auto found = args->find(Value("url"));
    if (found != args->end()) {
      if (auto text = std::get_if<std::string>(&found->second)) url = WebUrl::Parse(DecodeUtf8(*text));
    }
  }
  if (!url) {
    result->Error("invalid_url", "请输入完整的 HTTP 或 HTTPS 地址，地址中请勿包含用户名或密码。");
    return;
  }
  opening_ = std::move(result);
  workspace_ = std::make_shared<WorkspaceView>(GetHandle(), ++generation_, std::move(*url));
  SetTimer(GetHandle(), kOpeningTimer, kOpeningTimeoutMs, nullptr);
  workspace_->Start();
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
  enable(IDM_CONNECTION, workspace_ != nullptr);
  enable(IDM_BACK, workspace_ && workspace_->CanGoBack());
  enable(IDM_FORWARD, workspace_ && workspace_->CanGoForward());
  enable(IDM_RELOAD, workspace_ && workspace_->visible());
}

LRESULT FlutterWindow::MessageHandler(HWND hwnd, UINT message, WPARAM wparam, LPARAM lparam) noexcept {
  if (message == WorkspaceView::kReady || message == WorkspaceView::kFailed ||
      message == WorkspaceView::kExternalLink) {
    if (!workspace_ || workspace_->generation() != wparam) return 0;
    if (message == WorkspaceView::kReady && opening_ && workspace_->error().empty()) {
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
    if (opening_) ReturnToConnection("workspace_timeout", "连接工作区超时，请检查服务器和网络后重试。", false);
    return 0;
  }
  if (message == WM_COMMAND && !lparam) {
    switch (LOWORD(wparam)) {
      case IDM_CONNECTION: ReturnToConnection("workspace_cancelled", "已返回连接页。", true); return 0;
      case IDM_BACK: if (workspace_) workspace_->GoBack(); return 0;
      case IDM_FORWARD: if (workspace_) workspace_->GoForward(); return 0;
      case IDM_RELOAD: if (workspace_) workspace_->Reload(); return 0;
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
