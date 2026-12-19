#include "workspace_view.h"

#include <shellapi.h>
#include <shlobj.h>
#include <wrl.h>

#include <cstdio>
#include <filesystem>
#include <utility>

namespace {
using Microsoft::WRL::Callback;
using Microsoft::WRL::ComPtr;

struct TaskString {
  LPWSTR value = nullptr;
  ~TaskString() { CoTaskMemFree(value); }
};

std::wstring HResultMessage(HRESULT hr) {
  wchar_t text[16]{};
  swprintf_s(text, L"0x%08lX", static_cast<unsigned long>(hr));
  return text;
}
}  // namespace

WorkspaceView::WorkspaceView(HWND owner, UINT_PTR generation)
    : owner_(owner), generation_(generation) {}

void WorkspaceView::Navigate(WebUrl url) {
  workspace_url_ = std::move(url);
  Check(webview_->Navigate(workspace_url_.absolute.c_str()), L"打开本地页面失败");
}
WorkspaceView::~WorkspaceView() { Close(); }

void WorkspaceView::Start() {
  surface_ = CreateWindowExW(0, L"STATIC", L"", WS_CHILD | WS_CLIPCHILDREN |
      WS_CLIPSIBLINGS, 0, 0, 0, 0, owner_, nullptr, GetModuleHandleW(nullptr), nullptr);
  if (!surface_) {
    Fail(L"创建工作区窗口失败。");
    return;
  }
  // The loader resolves its own documented overrides. Supplying no default
  // when the environment is set also avoids touching the real user profile.
  std::filesystem::path profile;
  if (GetEnvironmentVariableW(L"WEBVIEW2_USER_DATA_FOLDER", nullptr, 0) == 0) {
    TaskString local_data;
    const HRESULT hr = SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &local_data.value);
    if (FAILED(hr)) {
      Check(hr, L"读取本地用户目录失败");
      return;
    }
    profile = std::filesystem::path(local_data.value) / L"LearnGraphDesktop" / L"WebView2";
  }
  Resize();
  const auto weak = weak_from_this();
  HRESULT hr = CreateCoreWebView2EnvironmentWithOptions(nullptr, profile.empty() ? nullptr : profile.c_str(), nullptr,
      Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
          [weak](HRESULT result, ICoreWebView2Environment* environment) -> HRESULT {
            auto self = weak.lock();
            if (!self || !self->active()) return S_OK;
            if (FAILED(result) || !environment) {
              self->Check(FAILED(result) ? result : E_POINTER,
                          L"启动 WebView2 失败，请检查 Microsoft Edge WebView2 运行时");
              return S_OK;
            }
            HRESULT create = environment->CreateCoreWebView2Controller(self->surface_,
                Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                    [weak](HRESULT status, ICoreWebView2Controller* controller) -> HRESULT {
                      auto view = weak.lock();
                      if (!view || !view->active()) {
                        if (controller) controller->Close();
                        return S_OK;
                      }
                      if (SUCCEEDED(status)) {
                        status = controller ? view->Configure(controller) : E_POINTER;
                      }
                      view->Check(status, L"初始化工作区失败，请检查或更新 WebView2 运行时");
                      return S_OK;
                    }).Get());
            self->Check(create, L"创建 WebView2 控制器失败");
            return S_OK;
          }).Get());
  Check(hr, L"启动 WebView2 失败，请检查 Microsoft Edge WebView2 运行时");
}

HRESULT WorkspaceView::Configure(ICoreWebView2Controller* controller) {
  controller_ = controller;
  HRESULT hr = controller_->get_CoreWebView2(&webview_);
  if (FAILED(hr)) return hr;
  if (FAILED(hr = controller_->put_IsVisible(FALSE))) return hr;
  Resize();

  const auto weak = weak_from_this();
  EventRegistrationToken token{};
  // These registrations have the same lifetime as the controller. Each handler
  // holds only a weak reference, and Close releases the view and all handlers.
  hr = webview_->add_NavigationStarting(Callback<ICoreWebView2NavigationStartingEventHandler>(
      [weak](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
        auto self = weak.lock();
        return self && self->active() ? self->NavigationStarting(args) : args->put_Cancel(TRUE);
      }).Get(), &token);
  if (FAILED(hr)) return hr;
  hr = webview_->add_NavigationCompleted(Callback<ICoreWebView2NavigationCompletedEventHandler>(
      [weak](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs* args) -> HRESULT {
        auto self = weak.lock();
        return self && self->active() ? self->NavigationCompleted(args) : S_OK;
      }).Get(), &token);
  if (FAILED(hr)) return hr;
  hr = webview_->add_NewWindowRequested(Callback<ICoreWebView2NewWindowRequestedEventHandler>(
      [weak](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) -> HRESULT {
        auto self = weak.lock();
        return self && self->active() ? self->NewWindowRequested(args) : args->put_Handled(TRUE);
      }).Get(), &token);
  if (FAILED(hr)) return hr;
  // This also covers requests from iframes. Ordinary frame loads (including
  // blob/PDF previews), downloads, file pickers and permission prompts keep
  // the runtime's normal handling.
  ComPtr<ICoreWebView2_18> protocol_events;
  if (FAILED(hr = webview_.As(&protocol_events))) return hr;
  hr = protocol_events->add_LaunchingExternalUriScheme(
      Callback<ICoreWebView2LaunchingExternalUriSchemeEventHandler>(
          [](ICoreWebView2*, ICoreWebView2LaunchingExternalUriSchemeEventArgs* args) -> HRESULT {
            return args->put_Cancel(TRUE);
          }).Get(), &token);
  if (FAILED(hr)) return hr;
  hr = webview_->add_ProcessFailed(Callback<ICoreWebView2ProcessFailedEventHandler>(
      [weak](ICoreWebView2*, ICoreWebView2ProcessFailedEventArgs* args) -> HRESULT {
        auto self = weak.lock();
        COREWEBVIEW2_PROCESS_FAILED_KIND kind;
        if (self && SUCCEEDED(args->get_ProcessFailedKind(&kind)) &&
            (kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED ||
             kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED)) {
          self->Fail(L"工作区浏览器已退出，请重新连接。");
        }
        return S_OK;
      }).Get(), &token);
  if (FAILED(hr)) return hr;
  // The ticket page redirects before React runs. Only the top-level, same-origin
  // app can finish startup. Never forward page data or launch URLs to the log.
  hr = webview_->add_WebMessageReceived(Callback<ICoreWebView2WebMessageReceivedEventHandler>(
      [weak](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
        auto self = weak.lock();
        if (!self || !self->active() || self->visible_) return S_OK;
        TaskString source, message;
        if (FAILED(args->get_Source(&source.value)) || !source.value ||
            FAILED(args->TryGetWebMessageAsString(&message.value)) || !message.value) return S_OK;
        auto url = WebUrl::Parse(source.value);
        if (!url || url->origin != self->workspace_url_.origin) return S_OK;
        const std::wstring value(message.value);
        if (value == L"lg:mounted") PostMessageW(self->owner_, kReady, self->generation_, 0);
        if (value == L"lg:asset-error") self->Fail(L"界面脚本加载失败。请完整解压或重新安装程序，并更新 WebView2。");
        if (value == L"lg:script-error") self->Fail(L"页面初始化异常。请更新 WebView2 后重试。");
        return S_OK;
      }).Get(), &token);
  if (FAILED(hr)) return hr;
  // The route marks readiness after leaving Suspense. A loading spinner or
  // caught React error must not finish startup, including in a hidden WebView.
  return webview_->AddScriptToExecuteOnDocumentCreated(LR"JS(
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
        window.chrome.webview.postMessage(value);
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
  )JS", Callback<ICoreWebView2AddScriptToExecuteOnDocumentCreatedCompletedHandler>(
      [weak](HRESULT result, LPCWSTR) -> HRESULT {
        auto self = weak.lock();
        if (!self || !self->active()) return S_OK;
        if (FAILED(result)) self->Check(result, L"注册界面启动检测失败");
        else PostMessageW(self->owner_, kPrepared, self->generation_, 0);
        return S_OK;
      }).Get());
}

HRESULT WorkspaceView::NavigationStarting(ICoreWebView2NavigationStartingEventArgs* args) {
  TaskString text;
  auto url = SUCCEEDED(args->get_Uri(&text.value)) && text.value
                 ? WebUrl::Parse(text.value) : std::nullopt;
  if (url && url->origin == workspace_url_.origin) {
    return args->get_NavigationId(&navigation_id_);
  }
  HRESULT hr = args->put_Cancel(TRUE);
  BOOL user = FALSE, redirect = TRUE;
  if (!visible_) {
    Fail(L"服务器将工作区重定向到了其他来源或非网页地址。请直接连接最终的工作区地址。");
  } else if (url && SUCCEEDED(args->get_IsUserInitiated(&user)) && user &&
             SUCCEEDED(args->get_IsRedirected(&redirect)) && !redirect) {
    OfferExternalLink(*url);
  }
  return hr;
}

HRESULT WorkspaceView::NavigationCompleted(ICoreWebView2NavigationCompletedEventArgs* args) {
  UINT64 id = 0;
  if (FAILED(args->get_NavigationId(&id)) || id != navigation_id_) return S_OK;
  BOOL success = FALSE;
  args->get_IsSuccess(&success);
  int status = 0;
  ComPtr<ICoreWebView2NavigationCompletedEventArgs2> response;
  if (SUCCEEDED(args->QueryInterface(IID_PPV_ARGS(&response)))) response->get_HttpStatusCode(&status);
  if (status >= 400) {
    Fail(L"工作区服务器返回 HTTP " + std::to_wstring(status) + L"。请检查地址后重新连接。");
  } else if (!success) {
    COREWEBVIEW2_WEB_ERROR_STATUS reason = COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN;
    args->get_WebErrorStatus(&reason);
    // Cancellation also occurs when a visible page starts a download.
    if (!visible_ || reason != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED) {
      Fail(L"加载工作区失败（WebView2 " + std::to_wstring(reason) + L"）。请检查服务器和网络后重试。");
    }
  }
  return S_OK;
}

HRESULT WorkspaceView::NewWindowRequested(ICoreWebView2NewWindowRequestedEventArgs* args) {
  HRESULT hr = args->put_Handled(TRUE);
  if (FAILED(hr)) return hr;
  BOOL user = FALSE;
  if (!visible_ || FAILED(args->get_IsUserInitiated(&user)) || !user) return S_OK;
  TaskString text;
  if (FAILED(args->get_Uri(&text.value)) || !text.value) return S_OK;
  auto url = WebUrl::Parse(text.value);
  if (!url) return S_OK;
  if (url->origin == workspace_url_.origin) return webview_->Navigate(url->absolute.c_str());
  OfferExternalLink(*url);
  return S_OK;
}

void WorkspaceView::OfferExternalLink(const WebUrl& url) {
  if (confirming_ || !external_link_.empty()) return;
  external_link_ = url.absolute;
  PostMessageW(owner_, kExternalLink, generation_, 0);
}

void WorkspaceView::ConfirmExternalLink() {
  if (!active() || confirming_ || external_link_.empty()) return;
  // MessageBox pumps messages. Keep the object alive if the owner closes,
  // and check active() again before launching the external handler.
  auto keep_alive = shared_from_this();
  confirming_ = true;
  std::wstring url = std::exchange(external_link_, {});
  const std::wstring prompt = L"在默认浏览器中打开此外部链接？\n\n" + url;
  int answer = MessageBoxW(owner_, prompt.c_str(), L"LearnGraph", MB_YESNO | MB_DEFBUTTON2 | MB_ICONQUESTION);
  if (answer == IDYES && active() &&
      reinterpret_cast<INT_PTR>(ShellExecuteW(owner_, L"open", url.c_str(), nullptr, nullptr, SW_SHOWNORMAL)) <= 32) {
    MessageBoxW(owner_, L"打开默认浏览器失败。请检查 Windows 默认浏览器设置。", L"LearnGraph", MB_OK | MB_ICONERROR);
  }
  confirming_ = false;
}

void WorkspaceView::Fail(const std::wstring& message) {
  if (!active()) return;
  error_ = message;
  PostMessageW(owner_, kFailed, generation_, 0);
}

void WorkspaceView::Check(HRESULT hr, const wchar_t* context) {
  if (FAILED(hr)) Fail(std::wstring(context) + L"（" + HResultMessage(hr) + L"）。");
}

void WorkspaceView::Resize() {
  if (!owner_ || !surface_) return;
  RECT bounds{};
  GetClientRect(owner_, &bounds);
  SetWindowPos(surface_, nullptr, 0, 0, bounds.right, bounds.bottom, SWP_NOZORDER | SWP_NOACTIVATE);
  if (controller_) controller_->put_Bounds(bounds);
}
void WorkspaceView::Moved() { if (controller_) controller_->NotifyParentWindowPositionChanged(); }
void WorkspaceView::Focus() {
  if (controller_ && visible_) controller_->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
}
HRESULT WorkspaceView::Show() {
  if (!active() || !controller_) return E_ABORT;
  Resize();
  HRESULT hr = controller_->put_IsVisible(TRUE);
  if (FAILED(hr)) return hr;
  SetWindowPos(surface_, HWND_TOP, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_SHOWWINDOW | SWP_NOACTIVATE);
  visible_ = true;
  Focus();
  return S_OK;
}
bool WorkspaceView::CanGoBack() const {
  BOOL value = FALSE;
  return visible_ && webview_ && SUCCEEDED(webview_->get_CanGoBack(&value)) && value;
}
bool WorkspaceView::CanGoForward() const {
  BOOL value = FALSE;
  return visible_ && webview_ && SUCCEEDED(webview_->get_CanGoForward(&value)) && value;
}
void WorkspaceView::GoBack() { if (CanGoBack()) Check(webview_->GoBack(), L"返回上一页失败"); }
void WorkspaceView::GoForward() { if (CanGoForward()) Check(webview_->GoForward(), L"前进失败"); }
void WorkspaceView::Reload() { if (visible_ && webview_) Check(webview_->Reload(), L"刷新工作区失败"); }
void WorkspaceView::Close() {
  owner_ = nullptr;
  visible_ = false;
  if (controller_) controller_->Close();
  webview_.Reset();
  controller_.Reset();
  if (surface_ && IsWindow(surface_)) DestroyWindow(surface_);
  surface_ = nullptr;
}
