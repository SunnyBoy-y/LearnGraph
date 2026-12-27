// The 32-bit shell reuses the same WebView2 adapter as the Flutter edition.
// The backend, authentication boundary and React workspace are identical.
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <filesystem>
#include <fstream>
#include <memory>
#include <optional>
#include <regex>
#include <string>
#include <thread>
#include "desktop_storage.h"
#include "resource.h"
#include "workspace_view.h"

namespace {
constexpr UINT kHostUrl = WM_APP + 50, kHostStopped = WM_APP + 51, kHostQuit = WM_APP + 52;
constexpr wchar_t kClass[] = L"LEARNGRAPH_NATIVE_WINDOW";
std::wstring Wide(const std::string& text) {
  const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), nullptr, 0);
  if (!size) return {};
  std::wstring result(size, 0);
  MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()), result.data(), size);
  return result;
}
std::wstring Quote(const std::filesystem::path& path) {
  // Windows file/directory names cannot contain a quote. These are absolute
  // regular paths, never command fragments or paths ending in a separator.
  return L"\"" + path.wstring() + L"\"";
}

class NativeWindow {
 public:
  HWND hwnd = nullptr;
  std::filesystem::path root, profile;
  ~NativeWindow() { Stop(); }
  bool Create(HINSTANCE instance) {
    wchar_t exe[32768]{};
    if (!GetModuleFileNameW(nullptr, exe, 32768)) return false;
    root = std::filesystem::path(exe).parent_path();
    profile = PortableDataRoot();
    if (profile.empty()) {
      wchar_t configured[32768]{};
      const auto copied = GetEnvironmentVariableW(L"LOCALAPPDATA", configured, 32768);
      if (copied && copied < 32768) {
        profile = std::filesystem::path(configured) / L"LearnGraphDesktop";
      } else {
        PWSTR local = nullptr;
        if (FAILED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &local))) return false;
        profile = std::filesystem::path(local) / L"LearnGraphDesktop";
        CoTaskMemFree(local);
      }
    }
    if (!profile.is_absolute()) return false;
    std::filesystem::create_directories(profile);
    // All editions share a profile identity so an x86/x64 switch cannot start
    // a second backend against the same database. The Python lock is final.
    tag = L"LearnGraph.Profile." + std::to_wstring(std::hash<std::wstring>{}(profile.wstring()));
    for (const auto name : {kClass, L"FLUTTER_RUNNER_WIN32_WINDOW"}) {
      HWND existing = nullptr;
      while ((existing = FindWindowExW(nullptr, existing, name, nullptr))) {
        if (GetPropW(existing, tag.c_str())) {
          ShowWindowAsync(existing, SW_RESTORE); SetForegroundWindow(existing); return true;
        }
      }
    }
    WNDCLASSW wc{}; wc.hInstance = instance; wc.lpszClassName = kClass; wc.lpfnWndProc = Procedure;
    wc.hIcon = LoadIconW(instance, MAKEINTRESOURCEW(IDI_APP_ICON));
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW); wc.hbrBackground = GetSysColorBrush(COLOR_WINDOW);
    if (!RegisterClassW(&wc)) return false;
    hwnd = CreateWindowW(kClass, L"LearnGraph", WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
      CW_USEDEFAULT, CW_USEDEFAULT, 1280, 800, nullptr, nullptr, instance, this);
    if (!hwnd) return false;
    SetPropW(hwnd, tag.c_str(), hwnd);
    ShowWindow(hwnd, SW_SHOW);
    return true;
  }
 private:
  HANDLE host = nullptr, input = nullptr;
  std::thread output;
  std::shared_ptr<WorkspaceView> view;
  std::optional<WebUrl> url;
  std::wstring tag;
  HWND message = nullptr, retry = nullptr;
  bool prepared = false, stopping = false;
  UINT_PTR generation = 0;
  void Record(const char* line) { std::ofstream(profile / L"startup.log", std::ios::app) << "[native] " << line << std::endl; }
  void Start() {
    Stop(); stopping = false; prepared = false; url.reset(); ++generation;
    ShowWindow(message, SW_SHOW); ShowWindow(retry, SW_HIDE);
    SetWindowTextW(message, L"正在启动本地工作区…");
    SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
    HANDLE read = nullptr, writer = nullptr, childInput = nullptr;
    if (!CreatePipe(&read, &writer, &sa, 0) || !CreatePipe(&childInput, &input, &sa, 0)) {
      if (read) CloseHandle(read); if (writer) CloseHandle(writer); Fail(); return;
    }
    SetHandleInformation(read, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(input, HANDLE_FLAG_INHERIT, 0);
    HANDLE log = CreateFileW((profile / L"startup.log").c_str(), FILE_APPEND_DATA,
      FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (log == INVALID_HANDLE_VALUE) { CloseHandle(read); CloseHandle(writer); CloseHandle(childInput); Fail(); return; }
    STARTUPINFOW si{}; si.cb = sizeof(si); si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = childInput; si.hStdOutput = writer; si.hStdError = log;
    PROCESS_INFORMATION process{};
    auto bundle = root / L"desktop-host";
    auto python = bundle / L"python/python.exe";
    const bool portable = !PortableDataRoot().empty();
    std::wstring command = Quote(python) + L" -I -u -X utf8 ";
    if (portable) command += L"-X " + Quote(std::filesystem::path(L"pycache_prefix=" + (profile / L"cache/pycache").wstring())) + L" ";
    command += Quote(bundle / L"desktop_host.py") + L" " + Quote(profile) + L" " +
      Quote(bundle / L"ui") + L" --port 0" + (portable ? L" --portable" : L"");
    const bool started = CreateProcessW(python.c_str(), command.data(), nullptr, nullptr, TRUE,
      CREATE_NO_WINDOW, nullptr, bundle.c_str(), &si, &process) != FALSE;
    CloseHandle(childInput); CloseHandle(writer); CloseHandle(log);
    if (!started) { CloseHandle(read); Fail(); return; }
    host = process.hProcess; CloseHandle(process.hThread);
    const HWND owner = hwnd;
    output = std::thread([owner, read, process_handle = host, epoch = generation] {
      std::string pending; char block[4096]; DWORD size;
      const std::regex launch(R"json(^\{\s*"url"\s*:\s*"(http://127\.0\.0\.1:[0-9]{1,5}/__desktop/start/[A-Za-z0-9_-]{43})"\s*\}$)json");
      while (ReadFile(read, block, sizeof(block), &size, nullptr) && size) {
        pending.append(block, size);
        if (pending.size() > 65536) break;
        size_t newline;
        while ((newline = pending.find('\n')) != std::string::npos) {
          auto line = pending.substr(0, newline); pending.erase(0, newline + 1);
          if (!line.empty() && line.back() == '\r') line.pop_back();
          if (line == "{\"event\":\"quit-for-update\"}") PostMessageW(owner, kHostQuit, epoch, 0);
          std::smatch match;
          if (std::regex_match(line, match, launch)) {
            auto value = new std::wstring(Wide(match[1]));
            if (!PostMessageW(owner, kHostUrl, epoch, reinterpret_cast<LPARAM>(value))) delete value;
          }
        }
      }
      CloseHandle(read);
      // Pipe EOF can precede the process becoming signaled. Notify only after
      // exit so the UI cannot consume and discard its sole stop notification.
      if (WaitForSingleObject(process_handle, INFINITE) == WAIT_OBJECT_0)
        PostMessageW(owner, kHostStopped, epoch, 0);
    });
    view = std::make_shared<WorkspaceView>(hwnd, generation); view->Start();
    SetTimer(hwnd, 1, 260000, nullptr);
  }
  void Stop() {
    stopping = true;
    if (view) { view->Close(); view.reset(); }
    if (input) { CloseHandle(input); input = nullptr; }
    if (host) {
      if (WaitForSingleObject(host, 20000) == WAIT_TIMEOUT) TerminateProcess(host, 1);
      WaitForSingleObject(host, 5000);
    }
    if (output.joinable()) output.join();
    if (host) { CloseHandle(host); host = nullptr; }
  }
  void Fail() {
    KillTimer(hwnd, 1);
    if (view) { view->Close(); view.reset(); }
    SetWindowTextW(message, L"无法打开本地工作区。请检查 WebView2 运行时和程序文件，查看数据目录中的 startup.log 后重试。");
    ShowWindow(message, SW_SHOW); ShowWindow(retry, SW_SHOW); Record("workspace failed");
  }
  LRESULT Handle(UINT type, WPARAM wp, LPARAM lp) {
    switch (type) {
      case WM_CREATE: {
        message = CreateWindowW(L"STATIC", L"", WS_CHILD | WS_VISIBLE | SS_CENTER, 40, 100, 1100, 90, hwnd, nullptr, nullptr, nullptr);
        retry = CreateWindowW(L"BUTTON", L"重试", WS_CHILD | BS_PUSHBUTTON, 540, 220, 120, 36, hwnd, reinterpret_cast<HMENU>(1), nullptr, nullptr);
        HMENU menu = GetSystemMenu(hwnd, FALSE);
        for (const auto item : {std::pair<UINT, const wchar_t*>(IDM_CONNECTION, L"工作区首页"),
             {IDM_BACK,L"后退"},{IDM_FORWARD,L"前进"},{IDM_RELOAD,L"刷新工作区"},{IDM_TERMINAL,L"打开本机终端"}})
          AppendMenuW(menu, MF_STRING, item.first, item.second);
        PostMessageW(hwnd, WM_COMMAND, 1, 0); return 0;
      }
      case WM_COMMAND: if (LOWORD(wp) == 1) Start(); return 0;
      case WM_SYSCOMMAND:
        if (view && wp == IDM_BACK) { view->GoBack(); return 0; }
        if (view && wp == IDM_FORWARD) { view->GoForward(); return 0; }
        if (view && wp == IDM_RELOAD) { view->Reload(); return 0; }
        if (view && wp == IDM_CONNECTION && url) { view->Navigate(*WebUrl::Parse(url->origin + L"/")); return 0; }
        if (wp == IDM_TERMINAL) {
          auto work = profile / L"terminal-workspace"; std::filesystem::create_directories(work);
          wchar_t system[MAX_PATH]{}; GetSystemDirectoryW(system, MAX_PATH);
          auto terminal = std::filesystem::path(system) / L"WindowsPowerShell/v1.0/powershell.exe";
          ShellExecuteW(hwnd, L"open", terminal.c_str(), L"-NoLogo -NoProfile", work.c_str(), SW_SHOW); return 0;
        }
        break;
      case kHostUrl: {
        std::unique_ptr<std::wstring> value(reinterpret_cast<std::wstring*>(lp));
        if (wp != generation) return 0;
        url = WebUrl::Parse(*value); if (prepared && url && view) view->Navigate(*url); return 0;
      }
      case WorkspaceView::kPrepared:
        if (wp == generation) { prepared = true; if (url && view) view->Navigate(*url); } return 0;
      case WorkspaceView::kReady:
        if (wp == generation && view) {
          if (SUCCEEDED(view->Show())) {
            KillTimer(hwnd, 1); ShowWindow(message, SW_HIDE); ShowWindow(retry, SW_HIDE); Record("workspace visible");
          } else Fail();
        } return 0;
      case WorkspaceView::kFailed: if (wp == generation) Fail(); return 0;
      case WorkspaceView::kExternalLink: if (view && wp == generation) view->ConfirmExternalLink(); return 0;
      case kHostStopped: if (wp == generation && !stopping && host && WaitForSingleObject(host, 0) == WAIT_OBJECT_0) Fail(); return 0;
      case kHostQuit: if (wp == generation && !stopping) PostMessageW(hwnd, WM_CLOSE, 0, 0); return 0;
      case WM_TIMER: Fail(); return 0;
      case WM_SIZE: if (view) view->Resize(); return 0;
      case WM_MOVE: if (view) view->Moved(); return 0;
      case WM_SETFOCUS: if (view) view->Focus(); return 0;
      case WM_CLOSE: Stop(); DestroyWindow(hwnd); return 0;
      case WM_DESTROY: PostQuitMessage(0); return 0;
    }
    return DefWindowProcW(hwnd, type, wp, lp);
  }
  static LRESULT CALLBACK Procedure(HWND window, UINT type, WPARAM wp, LPARAM lp) {
    auto self = reinterpret_cast<NativeWindow*>(GetWindowLongPtrW(window, GWLP_USERDATA));
    if (type == WM_NCCREATE) {
      self = static_cast<NativeWindow*>(reinterpret_cast<CREATESTRUCTW*>(lp)->lpCreateParams);
      self->hwnd = window; SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
    }
    return self ? self->Handle(type, wp, lp) : DefWindowProcW(window, type, wp, lp);
  }
};
}

int APIENTRY wWinMain(HINSTANCE instance, HINSTANCE, wchar_t*, int) {
  if (!ConfigurePortableStorage() || FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) return 1;
  int result = 1;
  try {
    NativeWindow window;
    if (window.Create(instance)) {
      result = 0;
      if (window.hwnd) {
        MSG message{}; BOOL state;
        while ((state = GetMessageW(&message, nullptr, 0, 0)) > 0) { TranslateMessage(&message); DispatchMessageW(&message); }
        result = state < 0 ? 1 : static_cast<int>(message.wParam);
      }
    }
  } catch (...) { MessageBoxW(nullptr, L"无法准备本地工作区，请检查安装目录和数据目录权限。", L"LearnGraph", MB_OK | MB_ICONERROR); }
  CoUninitialize(); return result;
}
