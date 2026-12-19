// Direct COM/ABI tests. HKLM is redirected only in this process to a
// unique volatile HKCU subtree. No installation, microphone or UAC needed.
#include <initguid.h>
#include "apo.h"
#include "ipc.h"
#include <algorithm>
#include <array>
#include <cstdio>
#include <cstdlib>
#include <sddl.h>

#define CHECK(test) do { if (!(test)) { \
  std::fprintf(stderr, "Failed at line %d: %s (Win32 %lu)\n", __LINE__, #test, GetLastError()); \
  std::exit(1); \
} } while (0)

namespace {
using namespace sounddeck::direct;
constexpr wchar_t selected[] = L"{0.0.1.00000000}.{ECC8357F-832C-4548-9403-FA30D4E2A4F7}";
constexpr wchar_t other[] = L"{0.0.1.00000000}.{9A342883-7924-443C-84C1-7C8FDAD2C709}";
constexpr wchar_t wrongUser[] = L"S-1-5-18";

struct Registry {
  HKEY temp = nullptr, state = nullptr;
  wchar_t path[100]{};
  Registry() {
    GUID unique{};
    wchar_t guid[39]{};
    DWORD disposition = 0;
    CHECK(CoCreateGuid(&unique) == S_OK && StringFromGUID2(unique, guid, ARRAYSIZE(guid)));
    CHECK(swprintf(path, ARRAYSIZE(path), L"Software\\SoundDeck-Mic-Test-%ls", guid) > 0);
    CHECK(!RegCreateKeyExW(HKEY_CURRENT_USER, path, 0, nullptr, REG_OPTION_VOLATILE, KEY_ALL_ACCESS,
                           nullptr, &temp, &disposition) && disposition == REG_CREATED_NEW_KEY);
    CHECK(!RegOverridePredefKey(HKEY_LOCAL_MACHINE, temp));
    HKEY config = nullptr;
    CHECK(!RegCreateKeyExW(temp, configKey, 0, nullptr, REG_OPTION_VOLATILE, KEY_ALL_ACCESS,
                           nullptr, &config, nullptr));
    CHECK(!RegSetValueExW(config, L"EndpointId", 0, REG_SZ,
                          reinterpret_cast<const BYTE*>(selected), sizeof selected));
    CHECK(!RegSetValueExW(config, L"UserSid", 0, REG_SZ,
                          reinterpret_cast<const BYTE*>(wrongUser), sizeof wrongUser));
    CHECK(!RegCreateKeyExW(config, L"State", 0, nullptr, REG_OPTION_VOLATILE, KEY_ALL_ACCESS,
                           nullptr, &state, nullptr));
    RegCloseKey(config);
    CHECK(setLatch(state, false));
  }
  ~Registry() {
    RegCloseKey(state);
    CHECK(!RegOverridePredefKey(HKEY_LOCAL_MACHINE, nullptr));
    RegCloseKey(temp);
    CHECK(!RegDeleteTreeW(HKEY_CURRENT_USER, path));
  }
};

template <class Interface> struct Stub : Interface {
  ULONG refs = 1;
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs; }
  ULONG STDMETHODCALLTYPE Release() override { return --refs; }
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID, void**) override { return E_NOINTERFACE; }
};

struct Media final : Stub<IAudioMediaType> {
  UNCOMPRESSEDAUDIOFORMAT format{floatPcm, 2, 4, 32, 48000, 3};
  HRESULT STDMETHODCALLTYPE IsCompressedFormat(BOOL* value) override { *value = FALSE; return S_OK; }
  HRESULT STDMETHODCALLTYPE IsEqual(IAudioMediaType*, DWORD*) override { return E_NOTIMPL; }
  const WAVEFORMATEX* STDMETHODCALLTYPE GetAudioFormat() override { return nullptr; }
  HRESULT STDMETHODCALLTYPE GetUncompressedAudioFormat(UNCOMPRESSEDAUDIOFORMAT* out) override {
    *out = format;
    return S_OK;
  }
};

struct Store final : Stub<IPropertyStore> {
  bool disabled = false;
  HRESULT STDMETHODCALLTYPE GetCount(DWORD*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetAt(DWORD, PROPERTYKEY*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE SetValue(REFPROPERTYKEY, REFPROPVARIANT) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE Commit() override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetValue(REFPROPERTYKEY key, PROPVARIANT* out) override {
    if (IsEqualPropertyKey(key, PKEY_AudioEndpoint_GUID)) {
      // A contradictory property must not override an explicit device ID.
      const auto* guid = std::wcsrchr(selected, L'{');
      out->vt = VT_LPWSTR;
      out->pwszVal = static_cast<LPWSTR>(CoTaskMemAlloc(39 * sizeof(wchar_t)));
      CHECK(out->pwszVal);
      std::wmemcpy(out->pwszVal, guid, 39);
      return S_OK;
    }
    out->vt = disabled ? VT_UI4 : VT_EMPTY;
    out->ulVal = disabled ? 1 : 0;
    return S_OK;
  }
};

struct Device final : Stub<IMMDevice> {
  const wchar_t* id = selected;
  HRESULT STDMETHODCALLTYPE Activate(REFIID, DWORD, PROPVARIANT*, void**) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE OpenPropertyStore(DWORD, IPropertyStore**) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetState(DWORD*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetId(LPWSTR* out) override {
    if (!id) return E_FAIL;
    const auto length = std::wcslen(id) + 1;
    *out = static_cast<LPWSTR>(CoTaskMemAlloc(length * sizeof(wchar_t)));
    CHECK(*out);
    std::wmemcpy(*out, id, length);
    return S_OK;
  }
};
struct Devices final : Stub<IMMDeviceCollection> {
  Device device;
  HRESULT STDMETHODCALLTYPE GetCount(UINT* count) override { *count = 2; return S_OK; }
  HRESULT STDMETHODCALLTYPE Item(UINT index, IMMDevice** out) override {
    CHECK(index == 1);
    device.AddRef();
    *out = &device;
    return S_OK;
  }
};

struct Host final : Stub<IUnknown> {
  IUnknown* inner = nullptr;
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** out) override {
    if (id != IID_IUnknown) return inner->QueryInterface(id, out);
    *out = static_cast<IUnknown*>(this);
    AddRef();
    return S_OK;
  }
};

struct Graph {
  Host host;
  IAudioProcessingObject* apo = nullptr;
  IAudioProcessingObjectRT* rt = nullptr;
  IAudioProcessingObjectConfiguration* config = nullptr;
  IAudioSystemEffects2* effects = nullptr;
  Media type;
  APO_CONNECTION_DESCRIPTOR descriptor{};
  APO_CONNECTION_DESCRIPTOR* desc = &descriptor;
  Graph(IClassFactory& factory, const wchar_t* id, bool disabled, bool discovery) {
    CHECK(factory.CreateInstance(&host, IID_PPV_ARGS(&apo)) == CLASS_E_NOAGGREGATION);
    CHECK(factory.CreateInstance(&host, IID_PPV_ARGS(&host.inner)) == S_OK);
    CHECK(host.QueryInterface(IID_PPV_ARGS(&apo)) == S_OK);
    IUnknown* identity = nullptr;
    CHECK(apo->QueryInterface(IID_PPV_ARGS(&identity)) == S_OK && identity == &host);
    identity->Release();
    CHECK(apo->QueryInterface(IID_PPV_ARGS(&rt)) == S_OK);
    CHECK(apo->QueryInterface(IID_PPV_ARGS(&config)) == S_OK);
    CHECK(apo->QueryInterface(IID_PPV_ARGS(&effects)) == S_OK);
    CHECK(config->LockForProcess(1, &desc, 1, &desc) == APOERR_NOT_INITIALIZED);
    APO_REG_PROPERTIES* registration = nullptr;
    CHECK(apo->GetRegistrationProperties(&registration) == S_OK && registration &&
          registration->clsid == effectId && registration->Flags == 15 &&
          registration->u32NumAPOInterfaces == 1 &&
          registration->iidAPOInterfaceList[0] == __uuidof(IAudioProcessingObject));
    CoTaskMemFree(registration);
    Devices devices;
    devices.device.id = id;
    Store store;
    store.disabled = disabled;
    APOInitSystemEffects2 init{};
    init.APOInit = {sizeof(init), effectId};
    init.pDeviceCollection = &devices;
    init.pAPOEndpointProperties = &store;
    init.pAPOSystemEffectsProperties = &store;
    init.InitializeForDiscoveryOnly = discovery;
    CHECK(apo->Initialize(sizeof(init), nullptr) == E_INVALIDARG);
    CHECK(apo->Initialize(sizeof(init), reinterpret_cast<BYTE*>(&init)) == S_OK);
    CHECK(apo->Initialize(0, nullptr) == APOERR_ALREADY_INITIALIZED);
    CHECK(devices.device.refs == 1 && devices.refs == 1 && store.refs == 1);
    GUID* found = nullptr;
    UINT count = 0;
    CHECK(effects->GetEffectsList(&found, &count, nullptr) == S_OK);
    if (!disabled && (!id || !std::wcscmp(id, selected))) CHECK(count == 1 && found && *found == effectId);
    else CHECK(!count && !found);
    CoTaskMemFree(found);
    descriptor.pFormat = &type;
    descriptor.u32MaxFrameCount = 480;
    CHECK(config->LockForProcess(1, &desc, 1, &desc) == S_OK);
    CHECK(config->LockForProcess(1, &desc, 1, &desc) == APOERR_APO_LOCKED);
  }
  ~Graph() {
    CHECK(config->UnlockForProcess() == S_OK);
    CHECK(config->UnlockForProcess() == APOERR_ALREADY_UNLOCKED);
    effects->Release();
    rt->Release();
    config->Release();
    apo->Release();
    CHECK(host.refs == 1 && type.refs == 1);
    host.inner->Release();
  }
  void waitLatency(HNSTIME expected) {
    for (int i = 0; i < 100; ++i) {
      HNSTIME latency = -1;
      CHECK(apo->GetLatency(&latency) == S_OK);
      if (latency == expected) return;
      Sleep(10);
    }
    CHECK(false);
  }
  void check(bool silent, bool alias, APO_BUFFER_FLAGS flags = BUFFER_VALID, UINT32 frames = 448) {
    std::array<float, 1025> in{}, out{};
    in.fill(.3125f);
    out.fill(-9.f);
    APO_CONNECTION_PROPERTY a{reinterpret_cast<UINT_PTR>(in.data()), frames, flags, 0};
    APO_CONNECTION_PROPERTY b{reinterpret_cast<UINT_PTR>(out.data()), 0, BUFFER_INVALID, 0};
    auto* src = &a;
    auto* dst = alias ? &a : &b;
    rt->APOProcess(1, &src, 1, &dst);
    const bool invalid = flags == BUFFER_INVALID || frames > 480;
    const unsigned n = invalid ? 0 : frames;
    CHECK(dst->u32ValidFrameCount == n);
    CHECK(dst->u32BufferFlags == (invalid ? BUFFER_INVALID : silent ? BUFFER_SILENT : BUFFER_VALID));
    auto& result = alias ? in : out;
    for (unsigned i = 0; i < n * 2; ++i) CHECK(result[i] == (silent ? 0.f : .3125f));
    CHECK(result[n * 2] == (alias ? .3125f : -9.f));
  }
};

void formats(IClassFactory& factory) {
  IAudioProcessingObject* apo = nullptr;
  CHECK(factory.CreateInstance(nullptr, IID_PPV_ARGS(&apo)) == S_OK);
  CHECK(apo->Initialize(0, nullptr) == S_OK);
  Media a, b;
  IAudioMediaType* matched = nullptr;
  CHECK(apo->IsInputFormatSupported(nullptr, &a, &matched) == S_OK && matched == &a);
  matched->Release();
  for (unsigned hz : {8000u, 16000u, 22050u, 32000u, 44100u, 48000u, 96000u, 192000u}) {
    b.format.fFramesPerSecond = static_cast<float>(hz);
    CHECK(apo->IsOutputFormatSupported(nullptr, &b, nullptr) == S_OK);
    CHECK(apo->IsOutputFormatSupported(&a, &b, nullptr) == (hz == 48000 ? S_OK : APOERR_FORMAT_NOT_SUPPORTED));
  }
  b.format.fFramesPerSecond = 48000.5f;
  CHECK(apo->IsInputFormatSupported(nullptr, &b, nullptr) == APOERR_FORMAT_NOT_SUPPORTED);
  b.format = a.format;
  b.format.dwSamplesPerFrame = 1;
  CHECK(apo->IsInputFormatSupported(nullptr, &b, nullptr) == APOERR_FORMAT_NOT_SUPPORTED);
  b.format.dwChannelMask = 4;
  CHECK(apo->IsInputFormatSupported(nullptr, &b, nullptr) == S_OK);
  b.format.dwValidBitsPerSample = 16;
  CHECK(apo->IsInputFormatSupported(nullptr, &b, nullptr) == APOERR_FORMAT_NOT_SUPPORTED);
  apo->Release();
}

// Run only in a non-elevated console session. A service, CI runner or
// administrator token must not be able to start a desktop worker here.
void desktopRendezvous(Registry& registry) {
  HANDLE h = nullptr;
  CHECK(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &h));
  Handle token(h);
  TOKEN_ELEVATION elevation{};
  DWORD session = 0, length = 0;
  alignas(TOKEN_USER) BYTE data[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  CHECK(GetTokenInformation(token, TokenElevation, &elevation, sizeof elevation, &length));
  CHECK(GetTokenInformation(token, TokenSessionId, &session, sizeof session, &length));
  CHECK(GetTokenInformation(token, TokenUser, data, sizeof data, &length));
  LPWSTR sid = nullptr;
  CHECK(ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(data)->User.Sid, &sid));
  CHECK(!RegSetKeyValueW(registry.temp, configKey, L"UserSid", REG_SZ, sid,
                         static_cast<DWORD>((std::wcslen(sid) + 1) * sizeof(wchar_t))));
  LocalFree(sid);

  sounddeck::Transport first, second;
  if (elevation.TokenIsElevated || !session || session != WTSGetActiveConsoleSessionId()) {
    CHECK(!first.open(selected) && latch(registry.state) == Latch::inactive);
    std::puts("Refused a non-desktop or elevated token. Desktop rendezvous needs a standard console login.");
    return;
  }
  CHECK(first.open(selected) && latch(registry.state) == Latch::armed);
  CHECK(!first.connected() && !second.open(selected));
  CHECK(!second.close());
  CHECK(latch(registry.state) == Latch::armed);
  Handle untrusted(CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, 0, 4096, nullptr));
  CHECK(untrusted && !ownerIs(untrusted));

  Settings settings;
  wchar_t name[160]{};
  CHECK(settings.load() && settings.pipeName(name, session));
  Handle client(CreateFileW(name, pipeRights, 0, nullptr, OPEN_EXISTING,
                            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr));
  Handle stop(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  CHECK(client && stop);
  Greeting greeting{};
  CHECK(!exchange(stop, client, Operation::read, &greeting, sizeof greeting, 1000));
  CHECK(!pipeAlive(client) && !first.connected());
  client.reset();
  first.abandon();
  CHECK(latch(registry.state) == Latch::armed);
  CHECK(second.open(selected));
  second.abandon();
  CHECK(latch(registry.state) == Latch::armed);
  CHECK(first.open(selected));
  CHECK(first.close() && latch(registry.state) == Latch::inactive);
  CHECK(!first.close());
  std::puts("Exclusive worker, rejected desktop peer and worker restart passed.");
}
}  // namespace

int main() {
  CHECK(SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED)));
  CHECK(DllCanUnloadNow() == S_OK);
  IClassFactory* factory = nullptr;
  CHECK(DllGetClassObject(GUID{}, IID_PPV_ARGS(&factory)) == CLASS_E_CLASSNOTAVAILABLE);
  CHECK(DllGetClassObject(effectId, IID_PPV_ARGS(&factory)) == S_OK);
  formats(*factory);
  Registry registry;
  Format format;
  CHECK(format.configure(48000, 2, 480));
  const auto latency = static_cast<HNSTIME>(duration(format.delayFrames(), format.rate));
  {
    Graph g(*factory, selected, false, false);
    CHECK(DllCanUnloadNow() == S_FALSE);
    g.waitLatency(0);
    for (bool alias : {false, true}) {
      g.check(false, alias);
      g.check(true, alias, BUFFER_SILENT);
      g.check(true, alias, BUFFER_INVALID);
      g.check(true, alias, BUFFER_VALID, 0);
      g.check(true, alias, BUFFER_VALID, 481);
    }
    CHECK(setLatch(registry.state, true));
    g.waitLatency(latency);
    g.check(true, false);
    g.check(true, true);
    CHECK(g.apo->Reset() == S_OK);
    g.check(true, false);
  }
  {
    // A new placement must prove live, nonempty callbacks of its own, even
    // on a digitally silent mic. A graph from the prior attempt cannot help.
    Graph previous(*factory, selected, false, false);
    GUID id{};
    wchar_t nonce[39]{};
    CHECK(CoCreateGuid(&id) == S_OK && StringFromGUID2(id, nonce, ARRAYSIZE(nonce)));
    CHECK(!RegSetKeyValueW(registry.temp, configKey, L"Verification", REG_SZ, nonce, sizeof nonce));
    Verification check;
    CHECK(!check.load(other) && check.load(selected));
    Handle event(CreateEventW(nullptr, FALSE, FALSE, check.name));
    CHECK(event && GetLastError() != ERROR_ALREADY_EXISTS);
    Graph candidate(*factory, selected, false, false);
    previous.check(true, false);
    candidate.check(true, false, BUFFER_VALID, 0);
    CHECK(WaitForSingleObject(event, 100) == WAIT_TIMEOUT);
    for (int n = 0; n < 3; ++n) {
      candidate.check(true, false, BUFFER_SILENT);
      CHECK(WaitForSingleObject(event, 1000) == WAIT_OBJECT_0);
    }
    CHECK(WaitForSingleObject(event, 100) == WAIT_TIMEOUT);
    CHECK(!RegDeleteKeyValueW(registry.temp, configKey, L"Verification"));
  }
  {
    // An armed endpoint remains silent on the very first callback after a
    // graph is recreated without the worker. Neither bypass is armed.
    Graph g(*factory, selected, false, false);
    g.check(true, false);
    Graph fallback(*factory, nullptr, false, false);
    fallback.check(true, false);
    Graph foreign(*factory, other, false, false);
    foreign.check(false, false);
    Graph disabled(*factory, selected, true, false);
    disabled.check(false, false);
    Graph discovery(*factory, selected, false, true);
    discovery.check(false, false);
    sounddeck::Transport worker;
    CHECK(!worker.open(other) && !worker.open(selected) && !worker.connected());
    CHECK(!worker.close());
    CHECK(latch(registry.state) == Latch::armed);
    CHECK(setLatch(registry.state, false));
    g.waitLatency(0);
    g.check(false, false);

    // Starting from pass-through makes each transition observable. Missing
    // or corrupt activation data must never be interpreted as a clean exit.
    CHECK(!RegDeleteValueW(registry.state, L"Armed"));
    g.waitLatency(latency);
    g.check(true, true);
    CHECK(setLatch(registry.state, false));
    g.waitLatency(0);
    g.check(false, false);
    const DWORD bad = 2;
    CHECK(!RegSetValueExW(registry.state, L"Armed", 0, REG_DWORD,
                          reinterpret_cast<const BYTE*>(&bad), sizeof bad));
    g.waitLatency(latency);
    g.check(true, false);
    CHECK(setLatch(registry.state, false));
    g.waitLatency(0);
    g.check(false, true);
  }
  desktopRendezvous(registry);
  factory->Release();
  CHECK(DllCanUnloadNow() == S_OK);
  CoUninitialize();
  std::puts("APO aggregation, registration, discovery, negotiation, endpoint identity, crash latch and recovery passed.");
}
