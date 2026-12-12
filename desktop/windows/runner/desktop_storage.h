#pragma once

#include <windows.h>

#include <filesystem>
#include <system_error>
#include <utility>
#include <vector>

// Opt in only through a regular marker next to the executable, never the cwd.
inline std::filesystem::path PortableDataRoot() {
  std::vector<wchar_t> executable(32768);
  const DWORD size = GetModuleFileNameW(nullptr, executable.data(),
                                       static_cast<DWORD>(executable.size()));
  if (!size || size >= executable.size()) return {};
  const auto folder = std::filesystem::path(executable.data()).parent_path();
  std::error_code error;
  if (!std::filesystem::is_regular_file(folder / L"learngraph.portable", error)) return {};
  return folder / L"LearnGraphData";
}

inline bool ConfigurePortableStorage() {
  const auto root = PortableDataRoot();
  if (root.empty()) return true;
  const std::pair<const wchar_t*, std::filesystem::path> directories[] = {
      {L"TEMP", root / L"cache" / L"tmp"},
      {L"TMP", root / L"cache" / L"tmp"},
      {L"WEBVIEW2_USER_DATA_FOLDER", root / L"WebView2"},
      {L"XDG_CACHE_HOME", root / L"cache"},
      {L"PIP_CACHE_DIR", root / L"cache" / L"pip"},
      {L"UV_CACHE_DIR", root / L"cache" / L"uv"},
      {L"NPM_CONFIG_CACHE", root / L"cache" / L"npm"},
      {L"PYTHONPYCACHEPREFIX", root / L"cache" / L"pycache"},
  };
  for (const auto& item : directories) {
    std::error_code error;
    std::filesystem::create_directories(item.second, error);
    if (error || !SetEnvironmentVariableW(item.first, item.second.c_str())) return false;
  }
  return true;
}
