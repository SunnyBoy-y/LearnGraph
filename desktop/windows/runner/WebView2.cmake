# Set LEARNGRAPH_WEBVIEW2_SDK (CMake cache or environment) to an extracted
# Microsoft.Web.WebView2.1.0.2903.40 package for an offline build.
set(LEARNGRAPH_WEBVIEW2_SDK "" CACHE PATH
    "Extracted Microsoft.Web.WebView2 1.0.2903.40 NuGet package")
if(NOT LEARNGRAPH_WEBVIEW2_SDK)
  set(LEARNGRAPH_WEBVIEW2_SDK "$ENV{LEARNGRAPH_WEBVIEW2_SDK}")
endif()
if(CMAKE_SIZEOF_VOID_P EQUAL 4)
  set(webview2_arch x86)
elseif(CMAKE_SIZEOF_VOID_P EQUAL 8 AND NOT CMAKE_VS_PLATFORM_NAME STREQUAL "ARM64")
  set(webview2_arch x64)
else()
  message(FATAL_ERROR "The LearnGraph Windows runner requires an x86 or x64 toolchain.")
endif()

if(LEARNGRAPH_WEBVIEW2_SDK)
  # Windows environment paths use backslashes; generated install scripts do not.
  file(TO_CMAKE_PATH "${LEARNGRAPH_WEBVIEW2_SDK}" webview2_sdk)
else()
  include(FetchContent)
  if(POLICY CMP0135)
    cmake_policy(SET CMP0135 NEW)
  endif()
  FetchContent_Declare(learngraph_webview2
    URL "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.2903.40/microsoft.web.webview2.1.0.2903.40.nupkg"
    DOWNLOAD_NAME "webview2.zip"
    URL_HASH SHA256=ef128016dd1e51c59178c827ed5b8aa3322c57afa8675d930f8109505542ad74
    TLS_VERIFY TRUE)
  FetchContent_MakeAvailable(learngraph_webview2)
  set(webview2_sdk "${learngraph_webview2_SOURCE_DIR}")
endif()

set(webview2_native "${webview2_sdk}/build/native")
function(verify_webview2_file path expected)
  if(NOT EXISTS "${path}")
    message(FATAL_ERROR "Missing ${path}. Supply the extracted WebView2 NuGet package root.")
  endif()
  file(SHA256 "${path}" actual)
  if(NOT actual STREQUAL expected)
    message(FATAL_ERROR "Unexpected WebView2 SDK file: ${path}. Use version 1.0.2903.40.")
  endif()
endfunction()
verify_webview2_file("${webview2_native}/include/WebView2.h"
  "8d298691104964129bd6bd8fc3119608607d794135752dc02217f72f7bddedb1")
if(webview2_arch STREQUAL "x86")
  verify_webview2_file("${webview2_native}/x86/WebView2LoaderStatic.lib"
    "5ef21c8187368b921b04e50e874f7816e8cc6533a35d151ee87461fd1e5ffa58")
else()
  verify_webview2_file("${webview2_native}/x64/WebView2LoaderStatic.lib"
    "e738055f2838022230fb0056c09ecff6395cb0138924fcd4f091748b41d12c73")
endif()
add_library(webview2_loader STATIC IMPORTED)
set_target_properties(webview2_loader PROPERTIES
  IMPORTED_LOCATION "${webview2_native}/${webview2_arch}/WebView2LoaderStatic.lib"
  INTERFACE_INCLUDE_DIRECTORIES "${webview2_native}/include")

if(LEARNGRAPH_NATIVE_SHELL)
  set(webview2_license_destination "licenses/WebView2")
else()
  set(webview2_license_destination "$<TARGET_FILE_DIR:${BINARY_NAME}>/licenses/WebView2")
endif()
install(FILES "${webview2_sdk}/LICENSE.txt" "${webview2_sdk}/NOTICE.txt"
  DESTINATION "${webview2_license_destination}" COMPONENT Runtime)
