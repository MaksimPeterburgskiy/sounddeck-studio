#pragma once
#include "stream.h"
#include "registration.h"
#include <windows.h>
#include <atomic>
#include <cwchar>

namespace sounddeck::direct {
inline constexpr wchar_t workerName[] = L"SoundDeckHost.exe";
inline constexpr DWORD mappingRights = FILE_MAP_READ | FILE_MAP_WRITE;
inline constexpr DWORD workerRights = PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE;
inline constexpr DWORD pipeRights = FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES |
                                    READ_CONTROL | SYNCHRONIZE;
static_assert(pipeRights == 0x120083 && (mappingRights | READ_CONTROL) == 0x20006);

class Handle {
  HANDLE value_ = nullptr;
 public:
  Handle() = default;
  explicit Handle(HANDLE h) { reset(h); }
  ~Handle() { reset(); }
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  void reset(HANDLE h = nullptr) {
    if (value_) CloseHandle(value_);
    value_ = h == INVALID_HANDLE_VALUE ? nullptr : h;
  }
  operator HANDLE() const { return value_; }
};

struct Clock {
  U64 frequency;
  Clock() {
    LARGE_INTEGER value{};
    QueryPerformanceFrequency(&value);
    frequency = static_cast<U64>(value.QuadPart);
  }
  U64 now() const {
    LARGE_INTEGER value{};
    QueryPerformanceCounter(&value);
    const U64 q = static_cast<U64>(value.QuadPart);
    return (q / frequency) * ticksPerSecond + (q % frequency) * ticksPerSecond / frequency;
  }
};

// One control thread owns each view. Pinning never spins, blocks, allocates
// or takes a mutex. Sequential consistency orders the pin before withdrawal
// or makes this reader see null. Only the control thread waits for old pins.
template <typename T> class Publication {
  std::atomic<T*> current_{nullptr};
  std::atomic<unsigned> readers_{0};
  static_assert(std::atomic<T*>::is_always_lock_free);
 public:
  class Pin {
    Publication& owner_;
   public:
    T* const view;
    explicit Pin(Publication& p) : owner_(p), view(p.acquire()) {}
    ~Pin() { --owner_.readers_; }
    Pin(const Pin&) = delete;
    Pin& operator=(const Pin&) = delete;
  };
  T* acquire() {
    ++readers_;
    return current_.load();
  }
  void publish(T& view) { current_.store(&view); }
  void withdraw() {
    current_.store(nullptr);
    while (readers_.load()) Sleep(1);
  }
};

struct Settings {
  wchar_t endpoint[96]{}, sid[192]{};
  bool load();
  bool matches(const Settings& other) const;
  bool pipeName(wchar_t (&name)[160], DWORD session) const;
};

enum class Latch { inactive, armed, invalid };
Latch latch(HKEY key);
bool setLatch(HKEY key, bool armed);
bool ownerIs(HANDLE handle, const wchar_t* expectedSid = nullptr);

// Only the variable parts of a Windows logon SID (S-1-5-5-X-Y) can be
// supplied by the verified desktop process. Never accept SDDL over IPC.
struct Greeting {
  unsigned version = protocol;
  DWORD session = 0, high = 0, low = 0;
};

struct Offer {
  unsigned version = protocol;
  unsigned streamBytes = sizeof(Stream);
  unsigned rate = 0, channels = 0, maximum = 0, delayMs = latencyMs;
  DWORD session = 0;
  GUID id{};
  wchar_t endpoint[96]{};
};
static_assert(std::is_trivially_copyable_v<Offer>);

// The audio engine creates a fresh, pagefile-backed section in session 0.
// The worker learns its random name only over the authenticated local pipe.
// Remove the temporary user ACE before allowing the first capture.
class Mapping {
  Handle section_;
  std::size_t locked_ = 0;
  bool map(const Format& f, bool create);
 public:
  Stream* stream = nullptr;
  ~Mapping();
  bool create(const Greeting& user, const Format& f, GUID& id);
  bool open(const GUID& id, const Format& f);
  bool seal();
};

enum class Operation { connect, read, write };
bool exchange(HANDLE stop, HANDLE pipe, Operation op, void* buffer, DWORD bytes, DWORD timeout);
inline bool pipeAlive(HANDLE pipe) {
  DWORD bytes = 0;
  return PeekNamedPipe(pipe, nullptr, 0, nullptr, &bytes, nullptr) && !bytes;
}
}  // namespace sounddeck::direct
