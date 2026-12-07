#include "web_url.h"

#include <windows.h>
#include <shlwapi.h>
#include <urlmon.h>
#include <wrl/client.h>

namespace {
struct UriString {
  BSTR value = nullptr;
  ~UriString() { SysFreeString(value); }
};
}  // namespace

std::optional<WebUrl> WebUrl::Parse(const std::wstring& input) {
  // Windows shell also accepts paths and protocol handlers. Only pass URLs
  // whose authority and scheme were parsed unambiguously to the browser.
  if (input.empty() || input.find_first_of(L"\\\"") != std::wstring::npos ||
      input.find_first_of(L"\r\n\t") != std::wstring::npos) {
    return std::nullopt;
  }
  for (wchar_t ch : input) {
    if (ch <= L' ' || ch == 0x7f) return std::nullopt;
  }
  const size_t authority = input.find(L"://");
  if (authority == std::wstring::npos) return std::nullopt;
  const size_t host_start = authority + 3;
  const size_t host_end = input.find_first_of(L"/?#", host_start);
  const std::wstring raw_host = input.substr(host_start, host_end - host_start);
  if (raw_host.empty() || raw_host.find_first_of(L"@%") != std::wstring::npos) {
    return std::nullopt;
  }
  Microsoft::WRL::ComPtr<IUri> uri;
  if (FAILED(CreateUri(input.c_str(), Uri_CREATE_CANONICALIZE |
                                          Uri_CREATE_NO_DECODE_EXTRA_INFO,
                       0, &uri))) return std::nullopt;
  DWORD scheme = 0;
  if (FAILED(uri->GetScheme(&scheme)) ||
      (scheme != URL_SCHEME_HTTP && scheme != URL_SCHEME_HTTPS)) {
    return std::nullopt;
  }
  UriString host, absolute;
  DWORD port = 0;
  if (uri->GetHost(&host.value) != S_OK || !host.value[0] ||
      uri->GetAbsoluteUri(&absolute.value) != S_OK ||
      uri->GetPort(&port) != S_OK) return std::nullopt;
  const std::wstring prefix = scheme == URL_SCHEME_HTTPS ? L"https://" : L"http://";
  std::wstring hostname(host.value);
  if (hostname.find(L':') != std::wstring::npos && hostname.front() != L'[') {
    hostname = L"[" + hostname + L"]";
  }
  return WebUrl{absolute.value, prefix + hostname + L":" + std::to_wstring(port)};
}
