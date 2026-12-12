#include <flutter/dart_project.h>
#include <windows.h>

#include <cstdlib>

#include "flutter_window.h"
#include "desktop_storage.h"
#include "utils.h"

namespace {
int Run() {
  flutter::DartProject project(L"data");
  project.set_dart_entrypoint_arguments(GetCommandLineArguments());
  FlutterWindow window(project);
  if (!window.Create(L"LearnGraph", {16, 16}, {1280, 800})) return EXIT_FAILURE;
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
