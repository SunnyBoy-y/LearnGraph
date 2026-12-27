// Use the Windows Shell progress dialog rather than a browser or a console.
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shlguid.h>
#include <filesystem>
#include <string>

int APIENTRY wWinMain(HINSTANCE, HINSTANCE, wchar_t*, int) {
  int count = 0;
  auto args = CommandLineToArgvW(GetCommandLineW(), &count);
  if (!args || count != 3) { if (args) LocalFree(args); return 1; }
  DWORD pid = 0;
  std::filesystem::path done;
  try { pid = std::stoul(args[1]); done = args[2]; }
  catch (...) { LocalFree(args); return 1; }
  LocalFree(args);
  HANDLE parent = OpenProcess(SYNCHRONIZE, FALSE, pid);
  if (!parent) return 1;
  if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) { CloseHandle(parent); return 1; }
  IProgressDialog* dialog = nullptr;
  if (FAILED(CoCreateInstance(CLSID_ProgressDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&dialog)))) {
    CoUninitialize(); CloseHandle(parent); return 1;
  }
  dialog->SetTitle(L"LearnGraph 正在更新");
  dialog->SetLine(1, L"正在校验并安装更新，完成后会自动重新启动。", FALSE, nullptr);
  dialog->SetLine(2, L"正在保留工作区数据，请稍候…", FALSE, nullptr);
  dialog->StartProgressDialog(nullptr, nullptr, PROGDLG_MARQUEEPROGRESS | PROGDLG_NOCANCEL | PROGDLG_NOTIME, nullptr);
  MSG message{};
  std::error_code error;
  while (WaitForSingleObject(parent, 100) == WAIT_TIMEOUT && !std::filesystem::exists(done, error)) {
    while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
      TranslateMessage(&message); DispatchMessageW(&message);
    }
  }
  dialog->StopProgressDialog();
  dialog->Release();
  CoUninitialize();
  CloseHandle(parent);
  return 0;
}
