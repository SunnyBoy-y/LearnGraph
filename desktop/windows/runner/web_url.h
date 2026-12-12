#pragma once

#include <optional>
#include <string>

// A canonical, absolute HTTP(S) URL without embedded credentials. The origin
// includes scheme, canonical host, and effective port independently of its path.
struct WebUrl {
  std::wstring absolute;
  std::wstring origin;
  static std::optional<WebUrl> Parse(const std::wstring& input);
};
