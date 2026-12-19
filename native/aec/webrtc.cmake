# Build the standalone freedesktop WebRTC AudioProcessing distribution and
# its own Abseil pin (subprojects/abseil-cpp.wrap) with the host toolchain.
include(FetchContent)
if(POLICY CMP0135)
  cmake_policy(SET CMP0135 NEW)
endif()
FetchContent_Declare(sounddeck_apm
  URL https://www.freedesktop.org/software/pulseaudio/webrtc-audio-processing/webrtc-audio-processing-2.1.tar.xz
      https://gstreamer.freedesktop.org/src/mirror/webrtc-audio-processing/webrtc-audio-processing-2.1.tar.xz
  URL_HASH SHA256=ae9302824b2038d394f10213cab05312c564a038434269f11dbf68f511f9f9fe
  TLS_VERIFY ON)
FetchContent_Declare(sounddeck_absl
  URL https://github.com/abseil/abseil-cpp/releases/download/20240722.0/abseil-cpp-20240722.0.tar.gz
      https://github.com/mesonbuild/wrapdb/releases/download/abseil-cpp_20240722.0-3/abseil-cpp-20240722.0.tar.gz
  URL_HASH SHA256=f50e5ac311a81382da7fa75b97310e4b9006474f9560ac46f54a9967f07d4ae3
  TLS_VERIFY ON
  SOURCE_SUBDIR skip_automatic_add)
FetchContent_MakeAvailable(sounddeck_apm sounddeck_absl)

# Ship the notices from the exact sources used to build the Windows host.
if(WIN32)
  set(notices "${CMAKE_CURRENT_BINARY_DIR}/WebRTC-NOTICES.txt")
  file(WRITE "${notices}" "WebRTC Audio Processing 2.1\n")
  foreach(path COPYING webrtc/LICENSE webrtc/PATENTS
      webrtc/common_audio/third_party/ooura/LICENSE webrtc/common_audio/third_party/spl_sqrt_floor/LICENSE
      webrtc/modules/third_party/fft/LICENSE webrtc/third_party/pffft/LICENSE webrtc/third_party/rnnoise/COPYING)
    file(READ "${sounddeck_apm_SOURCE_DIR}/${path}" text)
    file(APPEND "${notices}" "\n${path}\n\n${text}\n")
  endforeach()
  file(READ "${sounddeck_absl_SOURCE_DIR}/LICENSE" text)
  file(APPEND "${notices}" "\nAbseil C++ 20240722.0\n\n${text}\n")
  if(MINGW)
    find_file(pthread_header pthread.h PATHS ${CMAKE_CXX_IMPLICIT_INCLUDE_DIRECTORIES} NO_DEFAULT_PATH REQUIRED)
    file(READ "${pthread_header}" header)
    string(REGEX MATCH "^[^#]+" license "${header}")
    if(NOT license MATCHES "Copyright")
      message(FATAL_ERROR "Missing winpthreads license in ${pthread_header}")
    endif()
    file(APPEND "${notices}" "\nMinGW-w64 winpthreads\n\n${license}")
  endif()
  install(FILES "${notices}" DESTINATION .)
endif()

# Only build the Abseil libraries used by APM. Keep installation and tests
# local to SoundDeck even when built by a multi-project generator.
set(BUILD_SHARED_LIBS OFF)
set(ABSL_PROPAGATE_CXX_STD ON)
set(ABSL_ENABLE_INSTALL OFF)
set(ABSL_BUILD_TESTING OFF)
if(MSVC AND CMAKE_MSVC_RUNTIME_LIBRARY MATCHES "^MultiThreaded" AND
    NOT CMAKE_MSVC_RUNTIME_LIBRARY MATCHES "DLL")
  set(ABSL_MSVC_STATIC_RUNTIME ON)
endif()
add_subdirectory("${sounddeck_absl_SOURCE_DIR}" "${sounddeck_absl_BINARY_DIR}" EXCLUDE_FROM_ALL)

# The pinned archive contains the APM subset only. Match its x64 meson.build
# sources, excluding other architectures, Android-only and unused test files.
set(rtc "${sounddeck_apm_SOURCE_DIR}/webrtc")
file(GLOB_RECURSE rtc_sources "${rtc}/*.c" "${rtc}/*.cc")
list(FILTER rtc_sources EXCLUDE REGEX "(_mips|_neon|test_utils|agc2_testing_common|audio_frame_operations|warn_current_thread_is_deadlocked)\\.cc?$")
add_library(sounddeck_webrtc STATIC ${rtc_sources})
target_compile_features(sounddeck_webrtc PRIVATE c_std_11)
target_include_directories(sounddeck_webrtc SYSTEM PUBLIC "${rtc}")
target_link_libraries(sounddeck_webrtc PUBLIC absl::base absl::strings absl::any_invocable)
target_compile_definitions(sounddeck_webrtc PUBLIC
  WEBRTC_LIBRARY_IMPL WEBRTC_ENABLE_AVX2 WEBRTC_APM_DEBUG_DUMP=0 RTC_DISABLE_LOGGING)
if(WIN32)
  # The upstream sources exclude Winsock 1. The host already uses
  # WIN32_LEAN_AND_MEAN and AEC3 includes Winsock 2 explicitly.
  target_compile_definitions(sounddeck_webrtc PRIVATE _WINSOCKAPI_)
  target_compile_definitions(sounddeck_webrtc PUBLIC
    WEBRTC_WIN NOMINMAX _USE_MATH_DEFINES __STDC_FORMAT_MACROS=1)
  target_link_libraries(sounddeck_webrtc PRIVATE winmm)
else()
  target_compile_definitions(sounddeck_webrtc PUBLIC WEBRTC_POSIX WEBRTC_LINUX)
endif()
if(NOT MSVC)
  # GCC 15 no longer transitively includes stdint in two upstream headers.
  target_compile_options(sounddeck_webrtc PRIVATE "$<$<COMPILE_LANGUAGE:CXX>:-include;cstdint>")
endif()

# Keep AVX2 out of generic code and runtime CPU detection.
list(FILTER rtc_sources INCLUDE REGEX "_avx2\\.cc$")
if(MSVC)
  set_source_files_properties(${rtc_sources} PROPERTIES COMPILE_OPTIONS "/arch:AVX2")
else()
  set_source_files_properties(${rtc_sources} PROPERTIES COMPILE_OPTIONS "-mavx2;-mfma")
endif()
