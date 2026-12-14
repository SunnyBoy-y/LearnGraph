#include <flutter/dart_project.h>
#include <windows.h>

#include <cstdlib>
#include <functional>
#include <string>

#include "flutter_window.h"
#include "desktop_storage.h"
#include "utils.h"

namespace {
// A window property is only a foreground shortcut. Python's profile lock
// remains authoritative for simultaneous launches and non-GUI clients.
std::wstring ProfileTag() {
  auto root = PortableDataRoot();
  if (root.empty()) {
    wchar_t path[32768]{};
    DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", path, 32768);
    if (!n || n >= 32768) return {};
    root = std::filesystem::path(path) / L"LearnGraphDesktop";
  }
  return L"LearnGraph.Profile." + std::to_wstring(std::hash<std::wstring>{}(root.wstring()));
}

int Run() {
  const auto tag = ProfileTag();
  if (!tag.empty()) {
    HWND existing = nullptr;
    while ((existing = FindWindowExW(nullptr, existing, L"FLUTTER_RUNNER_WIN32_WINDOW", nullptr)) != nullptr) {
      if (!GetPropW(existing, tag.c_str())) continue;
      if (IsIconic(existing) || !IsWindowVisible(existing)) {
        ShowWindowAsync(existing, IsIconic(existing) ? SW_RESTORE : SW_SHOW);
      }
      SetForegroundWindow(existing);
      return EXIT_SUCCESS;
    }
  }
  flutter::DartProject project(L"data");
  project.set_dart_entrypoint_arguments(GetCommandLineArguments());
  FlutterWindow window(project);
  if (!window.Create(L"LearnGraph", {16, 16}, {1280, 800})) return EXIT_FAILURE;
  if (!tag.empty()) SetPropW(window.GetHandle(), tag.c_str(), window.GetHandle());
  window.SetQuitOnClose(true);
  MSG message{};
  BOOL status;
  while ((status = GetMessageW(&message, nullptr, 0, 0)) > 0) {
    TranslateMessage(&message);
    DispatchMessageW(&message);
  }
  return status == -1 ? EXIT_FAILURE : static_cast<int>(message.wParam);
}
}  // namespace

int APIENTRY wWinMain(HINSTANCE, HINSTANCE, wchar_t*, int) {
  if (!AttachConsole(ATTACH_PARENT_PROCESS) && IsDebuggerPresent()) CreateAndAttachConsole();
  if (!ConfigurePortableStorage()) {
    const auto root = PortableDataRoot();
    const auto message = std::wstring(L"便携数据目录准备失败，请将完整程序移到可写目录后重试。\n\n") + root.wstring();
    MessageBoxW(nullptr, message.c_str(), L"LearnGraph", MB_OK | MB_ICONERROR);
    return EXIT_FAILURE;
  }
  if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) return EXIT_FAILURE;
  int result = Run();
  CoUninitialize();
  return result;
}
