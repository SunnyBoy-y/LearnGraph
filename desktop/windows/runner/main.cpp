#include <flutter/dart_project.h>
#include <windows.h>

#include <cstdlib>

#include "flutter_window.h"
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
  if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) return EXIT_FAILURE;
  int result = Run();
  CoUninitialize();
  return result;
}
