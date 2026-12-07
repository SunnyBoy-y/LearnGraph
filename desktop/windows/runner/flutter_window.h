#pragma once

#include <flutter/dart_project.h>
#include <flutter/encodable_value.h>
#include <flutter/flutter_view_controller.h>
#include <flutter/method_channel.h>

#include "win32_window.h"
#include "workspace_view.h"

class FlutterWindow : public Win32Window {
 public:
  explicit FlutterWindow(const flutter::DartProject& project);
  ~FlutterWindow() override;
 protected:
  bool OnCreate() override;
  void OnDestroy() override;
  LRESULT MessageHandler(HWND window, UINT message, WPARAM wparam,
                         LPARAM lparam) noexcept override;
 private:
  using Value = flutter::EncodableValue;
  using Result = flutter::MethodResult<Value>;
  void HandleMethod(const flutter::MethodCall<Value>& call, std::unique_ptr<Result> result);
  void ReturnToConnection(const char* error_code, const std::string& message, bool notify);
  void UpdateMenu(HMENU menu);
  flutter::DartProject project_;
  std::unique_ptr<flutter::FlutterViewController> flutter_controller_;
  std::unique_ptr<flutter::MethodChannel<Value>> channel_;
  std::unique_ptr<Result> opening_;
  std::shared_ptr<WorkspaceView> workspace_;
  UINT_PTR generation_ = 0;
};
