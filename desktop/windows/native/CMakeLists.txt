cmake_minimum_required(VERSION 3.21)
project(LearnGraphNative LANGUAGES CXX)
set(BINARY_NAME learngraph)
set(LEARNGRAPH_NATIVE_SHELL TRUE)
set(RUNNER "${CMAKE_CURRENT_SOURCE_DIR}/../runner")
add_executable(learngraph WIN32 main.cpp "${RUNNER}/workspace_view.cpp"
  "${RUNNER}/web_url.cpp" "${RUNNER}/Runner.rc" "${RUNNER}/runner.exe.manifest")
target_compile_features(learngraph PRIVATE cxx_std_17)
target_compile_options(learngraph PRIVATE /utf-8 /W4)
target_compile_definitions(learngraph PRIVATE UNICODE _UNICODE NOMINMAX
  FLUTTER_VERSION="${LEARNGRAPH_VERSION}" FLUTTER_VERSION_MAJOR=${LEARNGRAPH_VERSION_MAJOR}
  FLUTTER_VERSION_MINOR=${LEARNGRAPH_VERSION_MINOR} FLUTTER_VERSION_PATCH=${LEARNGRAPH_VERSION_PATCH}
  FLUTTER_VERSION_BUILD=1)
target_include_directories(learngraph PRIVATE "${RUNNER}")
include("${RUNNER}/WebView2.cmake")
target_link_libraries(learngraph PRIVATE webview2_loader urlmon oleaut32 shell32 ole32 shlwapi version)
install(TARGETS learngraph RUNTIME DESTINATION .)
