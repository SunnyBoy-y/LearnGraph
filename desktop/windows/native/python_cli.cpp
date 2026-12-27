// Relocatable console entry point for bundled Python packages. uv can create
// launchers for its host architecture when installing a 32-bit target.
#include <windows.h>
#include <shellapi.h>
#include <filesystem>
#include <string>

static std::wstring Quote(const std::wstring& value) {
  std::wstring result = L"\"";
  size_t slashes = 0;
  for (const auto ch : value) {
    if (ch == L'\\') { ++slashes; continue; }
    result.append(ch == L'\"' ? 2 * slashes + 1 : slashes, L'\\');
    slashes = 0; result += ch;
  }
  result.append(2 * slashes, L'\\'); result += L'\"';
  return result;
}
int wmain() {
  wchar_t name[32768]{};
  if (!GetModuleFileNameW(nullptr, name, 32768)) return 1;
  const std::filesystem::path executable(name);
  const auto python = executable.parent_path().parent_path().parent_path().parent_path() / L"python.exe";
  auto script = executable; script.replace_filename(executable.stem().wstring() + L"-script.py");
  int count = 0; auto args = CommandLineToArgvW(GetCommandLineW(), &count);
  if (!args) return 1;
  std::wstring command = Quote(python.wstring()) + L" -I " + Quote(script.wstring());
  for (int i = 1; i < count; ++i) command += L" " + Quote(args[i]);
  LocalFree(args);
  STARTUPINFOW startup{}; startup.cb = sizeof(startup);
  PROCESS_INFORMATION process{};
  if (!CreateProcessW(python.c_str(), command.data(), nullptr, nullptr, TRUE, 0, nullptr, nullptr, &startup, &process)) return 1;
  CloseHandle(process.hThread); WaitForSingleObject(process.hProcess, INFINITE);
  DWORD code = 1; GetExitCodeProcess(process.hProcess, &code); CloseHandle(process.hProcess);
  return static_cast<int>(code);
}
