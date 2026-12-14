#pragma once

#include <windows.h>
#include <wrl/client.h>
#include <WebView2.h>

#include <memory>
#include <string>

#include "web_url.h"

// All calls and COM callbacks run on the window's STA. Posted messages carry
// a generation so completions from a closed view cannot affect the next one.
class WorkspaceView : public std::enable_shared_from_this<WorkspaceView> {
 public:
  static constexpr UINT kReady = WM_APP + 41;
  static constexpr UINT kFailed = WM_APP + 42;
  static constexpr UINT kExternalLink = WM_APP + 43;
  static constexpr UINT kPrepared = WM_APP + 44;
  WorkspaceView(HWND owner, UINT_PTR generation);
  void Navigate(WebUrl url);
  ~WorkspaceView();
  void Start();
  void Close();
  HRESULT Show();
  void Resize();
  void Moved();
  void Focus();
  bool CanGoBack() const;
  bool CanGoForward() const;
  void GoBack();
  void GoForward();
  void Reload();
  void ConfirmExternalLink();
  const std::wstring& error() const { return error_; }
  bool visible() const { return visible_; }
  UINT_PTR generation() const { return generation_; }

 private:
  HRESULT Configure(ICoreWebView2Controller* controller);
  HRESULT NavigationStarting(ICoreWebView2NavigationStartingEventArgs* args);
  HRESULT NavigationCompleted(ICoreWebView2NavigationCompletedEventArgs* args);
  HRESULT NewWindowRequested(ICoreWebView2NewWindowRequestedEventArgs* args);
  void OfferExternalLink(const WebUrl& url);
  void Fail(const std::wstring& message);
  void Check(HRESULT hr, const wchar_t* context);
  bool active() const { return owner_ && error_.empty(); }

  HWND owner_;
  const UINT_PTR generation_;
  WebUrl workspace_url_;
  HWND surface_ = nullptr;
  Microsoft::WRL::ComPtr<ICoreWebView2Controller> controller_;
  Microsoft::WRL::ComPtr<ICoreWebView2> webview_;
  UINT64 navigation_id_ = 0;
  bool visible_ = false;
  bool confirming_ = false;
  std::wstring external_link_;
  std::wstring error_;
};
