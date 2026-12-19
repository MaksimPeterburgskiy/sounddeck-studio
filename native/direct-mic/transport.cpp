#include "ipc.h"
#include <aclapi.h>
#include <roapi.h>
#include <sddl.h>
#include <winstring.h>
#ifdef __MINGW32__
// MinGW-w64 13 defines boolean and BYTE identically, then specializes
// IReference twice. The AppCapability interfaces use neither specialization.
#define ____FIReference_1_boolean_INTERFACE_DEFINED__
#endif
#include <windows.security.authorization.appcapabilityaccess.h>
#include <wtsapi32.h>
#include <new>

namespace sounddeck {
using namespace direct;
namespace {

bool selectedUser(const Settings& settings, Greeting& user) {
  Handle token;
  HANDLE h = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &h)) return false;
  token.reset(h);
  TOKEN_ELEVATION elevation{};
  alignas(TOKEN_USER) BYTE data[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  DWORD length = 0;
  PSID expected = nullptr;
  if (!GetTokenInformation(token, TokenElevation, &elevation, sizeof elevation, &length) ||
      elevation.TokenIsElevated ||
      !GetTokenInformation(token, TokenSessionId, &user.session, sizeof user.session, &length) ||
      !user.session || user.session != WTSGetActiveConsoleSessionId() ||
      !GetTokenInformation(token, TokenUser, data, sizeof data, &length) ||
      !ConvertStringSidToSidW(settings.sid, &expected)) return false;
  const bool matches = EqualSid(reinterpret_cast<TOKEN_USER*>(data)->User.Sid, expected) != FALSE;
  LocalFree(expected);
  alignas(TOKEN_GROUPS) BYTE groups[sizeof(TOKEN_GROUPS) + SECURITY_MAX_SID_SIZE]{};
  if (!matches || !GetTokenInformation(token, TokenLogonSid, groups, sizeof groups, &length)) return false;
  const auto* logons = reinterpret_cast<TOKEN_GROUPS*>(groups);
  if (logons->GroupCount != 1) return false;
  const auto sid = logons->Groups[0].Sid;
  constexpr SID_IDENTIFIER_AUTHORITY nt = SECURITY_NT_AUTHORITY;
  if (!IsValidSid(sid) || *GetSidSubAuthorityCount(sid) != SECURITY_LOGON_IDS_RID_COUNT ||
      std::memcmp(GetSidIdentifierAuthority(sid), &nt, sizeof nt) ||
      *GetSidSubAuthority(sid, 0) != SECURITY_LOGON_IDS_RID) return false;
  user.high = *GetSidSubAuthority(sid, 1);
  user.low = *GetSidSubAuthority(sid, 2);
  return true;
}

bool unlocked(DWORD session) {
  if (WTSGetActiveConsoleSessionId() != session) return false;
  LPWSTR data = nullptr;
  DWORD bytes = 0;
  if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session, WTSSessionInfoEx,
                                   &data, &bytes)) return false;
  const auto* info = reinterpret_cast<const WTSINFOEXW*>(data);
  bool active = false;
  if (info && bytes >= sizeof(*info) && info->Level == 1) {
    const auto& state = info->Data.WTSInfoExLevel1;
    active = state.SessionId == session && state.SessionState == WTSActive &&
             state.SessionFlags == WTS_SESSIONSTATE_UNLOCK;
  }
  WTSFreeMemory(data);
  return active;
}

// This check never prompts. The host additionally authorizes physical
// capture by opening a WASAPI stream before setting the capture gate.
class MicrophoneAccess {
  using Capability = ABI::Windows::Security::Authorization::AppCapabilityAccess::IAppCapability;
  const HRESULT initialized_ = RoInitialize(RO_INIT_MULTITHREADED);
  Capability* microphone_ = nullptr;

  bool create() {
    using namespace ABI::Windows::Security::Authorization::AppCapabilityAccess;
    constexpr wchar_t className[] = L"Windows.Security.Authorization.AppCapabilityAccess.AppCapability";
    constexpr wchar_t name[] = L"microphone";
    HSTRING_HEADER a{}, b{};
    HSTRING type = nullptr, capability = nullptr;
    IAppCapabilityStatics* factory = nullptr;
    if (FAILED(initialized_) ||
        FAILED(WindowsCreateStringReference(className, ARRAYSIZE(className) - 1, &a, &type)) ||
        FAILED(WindowsCreateStringReference(name, ARRAYSIZE(name) - 1, &b, &capability)) ||
        FAILED(RoGetActivationFactory(type, IID_PPV_ARGS(&factory)))) return false;
    const auto hr = factory->Create(capability, &microphone_);
    factory->Release();
    return SUCCEEDED(hr) && microphone_;
  }
 public:
  ~MicrophoneAccess() {
    if (microphone_) microphone_->Release();
    if (SUCCEEDED(initialized_)) RoUninitialize();
  }
  bool permitted() {
    using namespace ABI::Windows::Security::Authorization::AppCapabilityAccess;
    AppCapabilityAccessStatus status{};
    if (!microphone_ && !create()) return false;
    if (SUCCEEDED(microphone_->CheckAccess(&status))) return status == AppCapabilityAccessStatus_Allowed;
    microphone_->Release();
    microphone_ = nullptr;
    return false;
  }
};

// Let the audio service verify this executable's path and wait for process
// death. It gets no handle duplication, VM access or process control rights.
bool allowVerification() {
  BYTE sid[SECURITY_MAX_SID_SIZE]{};
  DWORD length = sizeof sid;
  PSECURITY_DESCRIPTOR sd = nullptr;
  PACL old = nullptr, updated = nullptr;
  if (!CreateWellKnownSid(WinLocalServiceSid, nullptr, sid, &length) ||
      GetSecurityInfo(GetCurrentProcess(), SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION,
                      nullptr, nullptr, &old, nullptr, &sd) != ERROR_SUCCESS) return false;
  EXPLICIT_ACCESSW entry{};
  entry.grfAccessPermissions = workerRights;
  entry.grfAccessMode = GRANT_ACCESS;
  entry.grfInheritance = NO_INHERITANCE;
  BuildTrusteeWithSidW(&entry.Trustee, sid);
  const bool ok = old && SetEntriesInAclW(1, &entry, old, &updated) == ERROR_SUCCESS &&
    SetSecurityInfo(GetCurrentProcess(), SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION,
                    nullptr, nullptr, updated, nullptr) == ERROR_SUCCESS;
  LocalFree(updated);
  LocalFree(sd);
  return ok;
}

HANDLE makePipe(const Settings& settings, DWORD session) {
  wchar_t name[160]{}, acl[480]{};
  SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, FALSE};
  if (!settings.pipeName(name, session) ||
      swprintf(acl, ARRAYSIZE(acl), L"O:%lsD:P(A;;GA;;;SY)(A;;0x120083;;;LS)(A;;GA;;;%ls)",
               settings.sid, settings.sid) < 0 ||
      !ConvertStringSecurityDescriptorToSecurityDescriptorW(acl, SDDL_REVISION_1,
                                                           &sa.lpSecurityDescriptor, nullptr))
    return nullptr;
  HANDLE h = CreateNamedPipeW(name, PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
      PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
      1, 1024, 1024, 0, &sa);
  LocalFree(sa.lpSecurityDescriptor);
  return h;
}

struct Link {
  Mapping map;
  Format format;
  Reader reader;
};
}  // namespace

struct Transport::Impl {
  Settings settings;
  HKEY state = nullptr;
  Handle stop, pipe, thread;
  Greeting user;
  Clock clock;
  Publication<Link> active;
  std::atomic<bool> denied{false};
  U64 gates = muted;  // Only the I/O thread mutates these settings.

  ~Impl() { if (state) RegCloseKey(state); }

  void serve(MicrophoneAccess& access) {
    ULONG clientSession = ~0u;
    Offer offer{};
    Link link;
    if (!GetNamedPipeClientSessionId(pipe, &clientSession) || clientSession != 0 ||
        !exchange(stop, pipe, Operation::write, &user, sizeof user, 2000) ||
        !exchange(stop, pipe, Operation::read, &offer, sizeof offer, 2000) ||
        offer.version != protocol || offer.streamBytes != sizeof(Stream) ||
        offer.session != user.session || offer.endpoint[ARRAYSIZE(offer.endpoint) - 1] ||
        _wcsicmp(offer.endpoint, settings.endpoint) || offer.delayMs != latencyMs ||
        !link.format.configure(offer.rate, offer.channels, offer.maximum) ||
        !link.map.open(offer.id, link.format) ||
        !exchange(stop, pipe, Operation::write, &offer.id, sizeof offer.id, 2000)) return;

    auto& stream = *link.map.stream;
    active.publish(link);
    while (WaitForSingleObject(stop, 0) == WAIT_TIMEOUT && pipeAlive(pipe)) {
      Settings current;
      if (latch(state) != Latch::armed || !current.load() || !settings.matches(current)) break;
      const U64 now = clock.now();
      const bool permitted = unlocked(user.session) && access.permitted();
      denied.store(!permitted);
      if (!permitted) break;
      stream.authorized.store(now);
      if (WaitForSingleObject(stop, 50) != WAIT_TIMEOUT) break;
    }
    stream.retired.store(1);
    active.withdraw();
  }

  static DWORD WINAPI control(void* arg) {
    auto& self = *static_cast<Impl*>(arg);
    MicrophoneAccess access;
    while (WaitForSingleObject(self.stop, 0) == WAIT_TIMEOUT) {
      if (self.denied.load()) {
        // Access may return after the last listener has closed. Do not
        // block on the next connection with a stale authorization error.
        if (!unlocked(self.user.session) || !access.permitted()) {
          if (WaitForSingleObject(self.stop, 250) != WAIT_TIMEOUT) break;
          continue;
        }
        self.denied.store(false);
      }
      if (exchange(self.stop, self.pipe, Operation::connect, nullptr, 0, INFINITE))
        self.serve(access);
      DisconnectNamedPipe(self.pipe);
      if (WaitForSingleObject(self.stop, self.denied.load() ? 250 : 10) != WAIT_TIMEOUT) break;
    }
    return 0;
  }

  bool start(const std::wstring& endpoint) {
    if (!settings.load() || endpoint.size() != std::wcslen(settings.endpoint) ||
        _wcsicmp(endpoint.c_str(), settings.endpoint) || !selectedUser(settings, user) ||
        RegOpenKeyExW(HKEY_LOCAL_MACHINE, stateKey, 0, KEY_WOW64_64KEY | KEY_QUERY_VALUE | KEY_SET_VALUE,
                      &state) != ERROR_SUCCESS || !allowVerification()) return false;
    stop.reset(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    pipe.reset(makePipe(settings, user.session));
    if (!stop || !pipe || !setLatch(state, true)) return false;
    thread.reset(CreateThread(nullptr, 0, control, this, 0, nullptr));
    return thread != nullptr;
  }

  bool finish(bool restore) {
    set(muted | voice | clips | capture, muted);
    SetEvent(stop);
    WaitForSingleObject(thread, INFINITE);
    Settings current;
    // A worker from an old desktop or attachment can never disarm its
    // successor. Retain ownership of the exclusive pipe until after disarm.
    return restore && unlocked(user.session) && current.load() && settings.matches(current)
           && setLatch(state, false);
  }

  void set(unsigned mask, unsigned flags) {
    gates = changeGates(gates, mask, flags);
    Publication<Link>::Pin pin(active);
    if (pin.view) pin.view->map.stream->gates.store(gates);
  }
};

Transport::Transport() = default;
Transport::~Transport() { abandon(); }

bool Transport::open(const std::wstring& endpoint) {
  abandon();
  std::unique_ptr<Impl> impl(new (std::nothrow) Impl);
  if (!impl || !impl->start(endpoint)) return false;
  impl_ = std::move(impl);
  return true;
}
void Transport::abandon() {
  if (impl_) impl_->finish(false);
  impl_.reset();
}
bool Transport::close() {
  const bool restored = impl_ && impl_->finish(true);
  impl_.reset();
  return restored;
}
void Transport::setSends(bool sendVoice, bool sendClips) {
  if (impl_) impl_->set(voice | clips, (sendVoice ? voice : 0u) | (sendClips ? clips : 0u));
}
void Transport::setCapture(bool enabled) {
  if (impl_) impl_->set(capture, enabled ? capture : 0u);
}
void Transport::setMicMuted(bool enabled) {
  if (impl_) impl_->set(muted, enabled ? muted : 0u);
}
bool Transport::read(float* interleaved, unsigned capacity, CaptureBlock& block) {
  if (!impl_) return false;
  Publication<Link>::Pin pin(impl_->active);
  if (!pin.view) return false;
  auto& link = *pin.view;
  // Newly reconnected mappings begin muted. Publish before the first pump.
  link.map.stream->gates.store(impl_->gates);
  return link.reader.read(*link.map.stream, link.format, interleaved, capacity, block, impl_->clock.now());
}
bool Transport::write(const CaptureBlock& block, const float* v, const float* c) {
  if (!impl_) return false;
  Publication<Link>::Pin pin(impl_->active);
  if (!pin.view) return false;
  auto& link = *pin.view;
  return link.reader.write(*link.map.stream, link.format, block, v, c, impl_->clock.now());
}
bool Transport::connected() const {
  if (!impl_) return false;
  Publication<Link>::Pin pin(impl_->active);
  return pin.view && pin.view->map.stream->connected(pin.view->format, impl_->clock.now());
}
bool Transport::capturePaused() const {
  if (!impl_) return false;
  Publication<Link>::Pin pin(impl_->active);
  // Engine::flush retires the generation on digital silence or a reset.
  return pin.view && !pin.view->map.stream->generation.load();
}
bool Transport::activeSession() {
  DWORD session = 0;
  return ProcessIdToSessionId(GetCurrentProcessId(), &session) && session && unlocked(session);
}
bool Transport::captureDenied() const { return impl_ && impl_->denied.load(); }
TransportStats Transport::stats() const {
  if (!impl_) return {};
  Publication<Link>::Pin pin(impl_->active);
  if (!pin.view) return {};
  const auto& stream = *pin.view->map.stream;
  return {stream.delivered.load(), stream.missed.load()};
}
}  // namespace sounddeck
