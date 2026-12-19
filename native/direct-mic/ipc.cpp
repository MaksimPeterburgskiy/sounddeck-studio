#include "ipc.h"
#include <aclapi.h>
#include <objbase.h>
#include <sddl.h>
#include <new>

namespace sounddeck::direct {
namespace {
template <std::size_t N>
bool readConfig(HKEY key, const wchar_t* field, wchar_t (&value)[N]) {
  DWORD bytes = sizeof(value);
  return RegGetValueW(key, nullptr, field, RRF_RT_REG_SZ, nullptr, value, &bytes) == ERROR_SUCCESS &&
         value[0] && bytes == (std::wcslen(value) + 1) * sizeof(wchar_t);
}

bool sectionName(const GUID& id, wchar_t (&name)[96]) {
  wchar_t guid[39]{};
  return StringFromGUID2(id, guid, ARRAYSIZE(guid)) &&
         swprintf(name, ARRAYSIZE(name), L"Global\\SoundDeck-Mic-%ls", guid) > 0;
}
}  // namespace

bool Settings::load() {
  HKEY key = nullptr;
  if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, configKey, 0, KEY_QUERY_VALUE | KEY_WOW64_64KEY, &key))
    return false;
  const bool read = readConfig(key, L"EndpointId", endpoint) && readConfig(key, L"UserSid", sid);
  RegCloseKey(key);
  PSID parsed = nullptr;
  if (!read || !endpointGuid(endpoint) || !ConvertStringSidToSidW(sid, &parsed)) return false;
  LPWSTR canonical = nullptr;
  const bool valid = IsValidSid(parsed) && ConvertSidToStringSidW(parsed, &canonical) &&
                     !std::wcscmp(sid, canonical);
  LocalFree(canonical);
  LocalFree(parsed);
  return valid;
}

bool Settings::matches(const Settings& other) const {
  return !_wcsicmp(other.endpoint, endpoint) && !std::wcscmp(other.sid, sid);
}

bool Settings::pipeName(wchar_t (&name)[160], DWORD session) const {
  return session && session != 0xffffffff &&
         swprintf(name, ARRAYSIZE(name), L"\\\\.\\pipe\\SoundDeck-Mic-%lu-%ls", session, endpoint) > 0;
}

Latch latch(HKEY key) {
  DWORD armed = 0, bytes = sizeof armed;
  if (!key || RegGetValueW(key, nullptr, L"Armed", RRF_RT_REG_DWORD, nullptr, &armed, &bytes) ||
      bytes != sizeof armed || armed > 1) return Latch::invalid;
  return armed ? Latch::armed : Latch::inactive;
}

bool setLatch(HKEY key, bool armed) {
  const DWORD value = armed ? 1 : 0;
  return key && RegSetValueExW(key, L"Armed", 0, REG_DWORD,
                               reinterpret_cast<const BYTE*>(&value), sizeof value) == ERROR_SUCCESS &&
         latch(key) == (armed ? Latch::armed : Latch::inactive);
}

bool ownerIs(HANDLE handle, const wchar_t* expectedSid) {
  PSECURITY_DESCRIPTOR sd = nullptr;
  PSID owner = nullptr, expected = nullptr;
  const auto kind = expectedSid ? SE_FILE_OBJECT : SE_KERNEL_OBJECT;
  if (GetSecurityInfo(handle, kind, OWNER_SECURITY_INFORMATION, &owner, nullptr, nullptr,
                      nullptr, &sd) != ERROR_SUCCESS) return false;
  const bool valid = owner && IsValidSid(owner) &&
      (expectedSid ? (ConvertStringSidToSidW(expectedSid, &expected) && EqualSid(owner, expected))
                   : (IsWellKnownSid(owner, WinLocalServiceSid) || IsWellKnownSid(owner, WinLocalSystemSid)));
  LocalFree(expected);
  LocalFree(sd);
  return valid;
}

Mapping::~Mapping() {
  if (!stream) return;
  if (locked_) VirtualUnlock(stream, locked_);
  UnmapViewOfFile(stream);
}

bool Mapping::map(const Format& f, bool create) {
  auto* address = MapViewOfFile(section_, mappingRights, 0, 0, sizeof(Stream));
  if (!address) return false;
  stream = create ? new (address) Stream{} : static_cast<Stream*>(address);
  if (!create) return true;
  const auto bytes = Stream::bytes(f);
  if (!VirtualLock(stream, bytes)) return false;
  locked_ = bytes;
  return true;
}

bool Mapping::create(const Greeting& user, const Format& f, GUID& id) {
  wchar_t name[96]{}, acl[320]{};
  SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, FALSE};
  if (FAILED(CoCreateGuid(&id)) || !sectionName(id, name) ||
      swprintf(acl, ARRAYSIZE(acl),
               L"D:P(A;;GA;;;SY)(A;;GA;;;LS)(A;;0x20006;;;S-1-5-5-%lu-%lu)S:(ML;;NW;;;ME)",
               user.high, user.low) < 0 ||
      !ConvertStringSecurityDescriptorToSecurityDescriptorW(acl, SDDL_REVISION_1,
                                                           &sa.lpSecurityDescriptor, nullptr))
    return false;
  HANDLE h = CreateFileMappingW(INVALID_HANDLE_VALUE, &sa, PAGE_READWRITE, 0, sizeof(Stream), name);
  const DWORD error = GetLastError();
  LocalFree(sa.lpSecurityDescriptor);
  section_.reset(h);
  return section_ && error != ERROR_ALREADY_EXISTS && map(f, true);
}

bool Mapping::open(const GUID& id, const Format& f) {
  wchar_t name[96]{};
  if (!sectionName(id, name)) return false;
  section_.reset(OpenFileMappingW(mappingRights | READ_CONTROL, FALSE, name));
  return section_ && ownerIs(section_) && map(f, false);
}

bool Mapping::seal() {
  PSECURITY_DESCRIPTOR sd = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
      L"D:P(A;;GA;;;SY)(A;;GA;;;LS)", SDDL_REVISION_1, &sd, nullptr)) return false;
  const bool ok = SetKernelObjectSecurity(section_, DACL_SECURITY_INFORMATION, sd) != FALSE;
  LocalFree(sd);
  return ok;
}

// All pipe I/O is off the engine and worker audio threads. Even a client
// disappearing mid-handshake must not keep an effect locked indefinitely.
bool exchange(HANDLE stop, HANDLE pipe, Operation op, void* buffer, DWORD bytes, DWORD timeout) {
  Handle complete(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  if (!complete) return false;
  OVERLAPPED ov{};
  ov.hEvent = complete;
  DWORD transferred = 0;
  const BOOL ok = op == Operation::connect ? ConnectNamedPipe(pipe, &ov)
                : op == Operation::read ? ReadFile(pipe, buffer, bytes, &transferred, &ov)
                : WriteFile(pipe, buffer, bytes, &transferred, &ov);
  if (ok) return transferred == bytes;
  const DWORD error = GetLastError();
  if (op == Operation::connect && error == ERROR_PIPE_CONNECTED) return true;
  if (error != ERROR_IO_PENDING) return false;
  HANDLE events[] = {stop, complete};
  if (WaitForMultipleObjects(2, events, FALSE, timeout) != WAIT_OBJECT_0 + 1) {
    CancelIoEx(pipe, &ov);
    GetOverlappedResult(pipe, &ov, &transferred, TRUE);
    return false;
  }
  return GetOverlappedResult(pipe, &ov, &transferred, FALSE) && transferred == bytes;
}
}  // namespace sounddeck::direct
