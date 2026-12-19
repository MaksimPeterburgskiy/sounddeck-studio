#include "effect-connection.h"
#include <objbase.h>

namespace sounddeck::direct {
namespace {
// The elevated installer owns this directory and may version the DLL. The
// worker must be the protected executable beside the currently loaded DLL.
bool siblingWorker(HANDLE process) {
  static constexpr wchar_t anchor[] = L"SoundDeck";
  HMODULE module = nullptr;
  wchar_t effect[1024]{}, worker[1024]{};
  DWORD length = ARRAYSIZE(worker);
  if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                          anchor, &module) ||
      !QueryFullProcessImageNameW(process, 0, worker, &length)) return false;
  const auto size = GetModuleFileNameW(module, effect, ARRAYSIZE(effect));
  if (!size || size >= ARRAYSIZE(effect)) return false;
  auto* filename = std::wcsrchr(effect, L'\\');
  if (!filename) return false;
  ++filename;
  if ((filename - effect) + ARRAYSIZE(workerName) > ARRAYSIZE(effect)) return false;
  std::wmemcpy(filename, workerName, ARRAYSIZE(workerName));
  return CompareStringOrdinal(effect, -1, worker, -1, TRUE) == CSTR_EQUAL;
}

bool openWorker(const Settings& settings, DWORD session, Handle& pipe, Handle& process) {
  wchar_t name[160]{};
  if (!settings.pipeName(name, session)) return false;
  // No server, including a pipe squatter, may impersonate the audio service.
  pipe.reset(CreateFileW(name, pipeRights, 0, nullptr, OPEN_EXISTING,
                         FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr));
  ULONG pid = 0, serverSession = 0;
  if (!pipe || !GetNamedPipeServerProcessId(pipe, &pid) || !pid ||
      !GetNamedPipeServerSessionId(pipe, &serverSession) || serverSession != session ||
      !ownerIs(pipe, settings.sid)) return false;
  process.reset(OpenProcess(workerRights, FALSE, pid));
  return process && WaitForSingleObject(process, 0) == WAIT_TIMEOUT && siblingWorker(process);
}
}  // namespace

bool EffectConnection::running() const {
  return fresh(lastCallback_.load(), clock_.now(), format_.callbackLimit() + maxControlGap);
}

void EffectConnection::attach(HANDLE changed, HKEY state) {
  Handle pipe, process;
  Offer offer;
  offer.session = WTSGetActiveConsoleSessionId();
  if (!openWorker(settings_, offer.session, pipe, process)) return;
  offer.rate = format_.rate;
  offer.channels = format_.channels;
  offer.maximum = format_.maximum;
  std::wmemcpy(offer.endpoint, settings_.endpoint, ARRAYSIZE(offer.endpoint));
  Mapping map;
  Greeting greeting{};
  GUID acknowledgement{};
  if (!exchange(stop_, pipe, Operation::read, &greeting, sizeof greeting, 2000) ||
      greeting.version != protocol || greeting.session != offer.session ||
      !map.create(greeting, format_, offer.id) ||
      !exchange(stop_, pipe, Operation::write, &offer, sizeof offer, 2000) ||
      !exchange(stop_, pipe, Operation::read, &acknowledgement, sizeof acknowledgement, 2000) ||
      acknowledgement != offer.id || !map.seal() || latch(state) != Latch::armed ||
      offer.session != WTSGetActiveConsoleSessionId()) return;

  engine_ = Engine{};
  active_.publish(*map.stream);
  HANDLE events[] = {stop_, changed, process};
  while (WaitForMultipleObjects(ARRAYSIZE(events), events, FALSE, 40) == WAIT_TIMEOUT &&
         running() && pipeAlive(pipe) && offer.session == WTSGetActiveConsoleSessionId() &&
         latch(state) == Latch::armed) {}
  // Unpublish before unlocking any pages. Another reader can only enter the
  // silence path, including when the worker process disappears mid-frame.
  map.stream->retired.store(1);
  active_.withdraw();
  engine_.retire(*map.stream, format_);
}

DWORD WINAPI EffectConnection::control(void* arg) {
  auto& self = *static_cast<EffectConnection*>(arg);
  U64 reported = 0;
  const auto checkStarted = GetTickCount64();
  while (WaitForSingleObject(self.stop_, 0) == WAIT_TIMEOUT) {
    HKEY state = nullptr;
    Handle changed(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    const bool watching = changed && !RegOpenKeyExW(HKEY_LOCAL_MACHINE, stateKey, 0,
        KEY_WOW64_64KEY | KEY_QUERY_VALUE | KEY_NOTIFY, &state) &&
        !RegNotifyChangeKeyValue(state, FALSE, REG_NOTIFY_CHANGE_LAST_SET, changed, TRUE);
    Settings current;
    const auto mode = current.load() && current.matches(self.settings_) ? latch(state) : Latch::invalid;
    self.armed_.store(mode != Latch::inactive);
    // Only the control thread touches kernel objects. Discovery, opening a
    // device and a single callback cannot pass the setup probe. Fresh silent
    // frames can, so a hardware mute never requires the user to speak.
    if (self.verification_.name[0]) {
      Verification currentCheck;
      const auto callback = self.lastCallback_.load();
      if (GetTickCount64() - checkStarted > 15000 || !currentCheck.load(self.settings_.endpoint) ||
          std::wcscmp(self.verification_.name, currentCheck.name)) self.verification_.name[0] = 0;
      else if (mode == Latch::armed && callback != reported && self.running()) {
        reported = callback;
        Handle check(OpenEventW(EVENT_MODIFY_STATE, FALSE, self.verification_.name));
        if (check) SetEvent(check);
      }
    }
    // Keep the verification graph silent even if a worker restarts during
    // the check. Normal transport resumes as soon as setup clears the nonce.
    if (!self.verification_.name[0] && mode == Latch::armed && self.running() && changed) self.attach(changed, state);
    HANDLE events[] = {self.stop_, changed};
    const DWORD delay = mode == Latch::inactive && watching ? INFINITE : mode == Latch::armed ? 25 : 250;
    WaitForMultipleObjects(changed ? 2 : 1, events, FALSE, delay);
    if (state) RegCloseKey(state);
  }
  return 0;
}

void EffectConnection::start(const Settings& settings, const Format& format) {
  settings_ = settings;
  verification_ = {};
  verification_.load(settings.endpoint);
  format_ = format;
  lastCallback_.store(0);
  // A graph created after a crash must be silent from its very first call.
  HKEY state = nullptr;
  RegOpenKeyExW(HKEY_LOCAL_MACHINE, stateKey, 0, KEY_WOW64_64KEY | KEY_QUERY_VALUE, &state);
  armed_.store(latch(state) != Latch::inactive);
  if (state) RegCloseKey(state);
  stop_.reset(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  if (stop_) thread_.reset(CreateThread(nullptr, 0, control, this, 0, nullptr));
  if (!thread_) armed_.store(true);
}

void EffectConnection::stop() {
  if (thread_) {
    SetEvent(stop_);
    WaitForSingleObject(thread_, INFINITE);
    thread_.reset();
  }
  stop_.reset();
  armed_.store(false);
}
}  // namespace sounddeck::direct
