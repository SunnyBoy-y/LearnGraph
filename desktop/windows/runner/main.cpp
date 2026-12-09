#include <flutter/dart_project.h>
#include <windows.h>
#include <objbase.h>

#include <cstdlib>
#include <filesystem>
#include <functional>
#include <string>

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

bool PreparePortableDirectory(std::wstring* executable) {
  std::wstring buffer(32768, L'\0');
  const DWORD length = GetModuleFileNameW(nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
  if (length == 0 || length >= buffer.size()) return false;
  buffer.resize(length);
  *executable = buffer;
  const auto root = std::filesystem::path(buffer).parent_path() / L"LearnGraphData";
  const auto temp = root / L"cache" / L"tmp";
  std::error_code error;
  std::filesystem::create_directories(temp, error);
  if (error) {
    const auto message = L"请把整个程序目录解压到可写位置后重试。\n数据目录：" + root.wstring();
    MessageBoxW(nullptr, message.c_str(), L"LearnGraph 数据目录创建失败", MB_OK | MB_ICONERROR);
    return false;
  }
  // 在引擎启动前设置，Dart 及其子进程的临时文件都留在便携目录内。
  return SetEnvironmentVariableW(L"TEMP", temp.c_str()) &&
         SetEnvironmentVariableW(L"TMP", temp.c_str());
}
}  // namespace

int APIENTRY wWinMain(HINSTANCE, HINSTANCE, wchar_t*, int) {
  if (!AttachConsole(ATTACH_PARENT_PROCESS) && IsDebuggerPresent()) CreateAndAttachConsole();
  std::wstring executable;
  if (!PreparePortableDirectory(&executable)) return EXIT_FAILURE;
  // 每份便携目录只允许一个实例，防止两个进程覆盖同一个 JSON 数据文件。
  const auto mutex_name = L"Local\\LearnGraph-" + std::to_wstring(std::hash<std::wstring>{}(executable));
  HANDLE instance_mutex = CreateMutexW(nullptr, FALSE, mutex_name.c_str());
  if (instance_mutex && GetLastError() == ERROR_ALREADY_EXISTS) {
    MessageBoxW(nullptr, L"这个目录的 LearnGraph 已在运行，请切回已有窗口。", L"LearnGraph", MB_OK | MB_ICONINFORMATION);
    CloseHandle(instance_mutex);
    return EXIT_SUCCESS;
  }
  // Flutter DirectManipulation、辅助功能及系统文件选择器需要 COM。
  const HRESULT com_result = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  const int result = Run();
  if (SUCCEEDED(com_result)) CoUninitialize();
  if (instance_mutex) CloseHandle(instance_mutex);
  return result;
}
