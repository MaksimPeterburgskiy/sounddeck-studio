#include <initguid.h>
#include "apo.h"
#include "effect-connection.h"
#include <new>

namespace {
using namespace sounddeck::direct;
std::atomic<long> live{0};

bool readFormat(IAudioMediaType* type, UNCOMPRESSEDAUDIOFORMAT& f) {
  if (!type || FAILED(type->GetUncompressedAudioFormat(&f)) || f.guidFormatType != floatPcm ||
      f.dwBytesPerSampleContainer != 4 || f.dwValidBitsPerSample != 32 ||
      f.dwSamplesPerFrame < 1 || f.dwSamplesPerFrame > 2 ||
      !supportedRate(f.fFramesPerSecond)) return false;
  unsigned speakers = 0;
  for (auto mask = f.dwChannelMask; mask; mask &= mask - 1) ++speakers;
  return !speakers || speakers == f.dwSamplesPerFrame;
}

bool enhancementsEnabled(IPropertyStore* effects) {
  if (!effects) return false;
  PROPVARIANT setting{};
  const HRESULT hr = effects->GetValue(PKEY_AudioEndpoint_Disable_SysFx, &setting);
  const bool enabled = SUCCEEDED(hr) && (setting.vt == VT_EMPTY ||
    (setting.vt == VT_UI4 && setting.ulVal == ENDPOINT_SYSFX_ENABLED));
  PropVariantClear(&setting);
  return enabled;
}

bool selectedEndpoint(IMMDeviceCollection* devices, IPropertyStore* endpoint, const Settings& settings) {
  // In both APOInitSystemEffects structures the last device is the endpoint.
  UINT count = 0;
  IMMDevice* device = nullptr;
  if (devices && SUCCEEDED(devices->GetCount(&count)) && count &&
      SUCCEEDED(devices->Item(count - 1, &device)) && device) {
    LPWSTR id = nullptr;
    const bool identified = SUCCEEDED(device->GetId(&id)) && id && *id;
    const bool matches = identified && !_wcsicmp(id, settings.endpoint);
    CoTaskMemFree(id);
    device->Release();
    // Only fall back to the endpoint property when GetId is unavailable.
    // An explicit ID for a different endpoint always wins.
    if (identified) return matches;
  }
  if (!endpoint) return false;
  PROPVARIANT value{};
  const auto* guid = std::wcsrchr(settings.endpoint, L'{');
  const bool matches = guid && SUCCEEDED(endpoint->GetValue(PKEY_AudioEndpoint_GUID, &value)) &&
                       value.vt == VT_LPWSTR && value.pwszVal && !_wcsicmp(value.pwszVal, guid);
  PropVariantClear(&value);
  return matches;
}

HRESULT negotiate(IAudioMediaType* other, IAudioMediaType* request, IAudioMediaType** result) {
  if (result) *result = nullptr;
  if (!request) return E_POINTER;
  UNCOMPRESSEDAUDIOFORMAT a{}, b{};
  if (!readFormat(request, a) || (other && (!readFormat(other, b) ||
      a.dwSamplesPerFrame != b.dwSamplesPerFrame || a.fFramesPerSecond != b.fFramesPerSecond ||
      a.dwChannelMask != b.dwChannelMask))) return APOERR_FORMAT_NOT_SUPPORTED;
  if (result) {
    request->AddRef();
    *result = request;
  }
  return S_OK;
}

class Effect final : public IAudioProcessingObject, public IAudioProcessingObjectRT,
                     public IAudioProcessingObjectConfiguration, public IAudioSystemEffects2 {
  // The audio engine aggregates the APO. Only the private IUnknown owns the
  // effect. All exposed interfaces share the engine's controlling identity.
  class Inner final : public IUnknown {
    Effect* effect;
    std::atomic<ULONG> refs{1};
   public:
    explicit Inner(Effect* owner) : effect(owner) {}
    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs; }
    ULONG STDMETHODCALLTYPE Release() override {
      const ULONG left = --refs;
      if (!left) delete effect;
      return left;
    }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** out) override {
      if (!out) return E_POINTER;
      if (id != IID_IUnknown) return effect->queryEffect(id, out);
      *out = static_cast<IUnknown*>(this);
      AddRef();
      return S_OK;
    }
  } inner{this};
  IUnknown* const controlling;
  bool initialized = false, enabled = false, discovery = false;
  Format format;
  Settings settings;
  EffectConnection connection;

  HRESULT queryEffect(REFIID id, void** out) {
    *out = nullptr;
    if (id == __uuidof(IAudioProcessingObject))
      *out = static_cast<IAudioProcessingObject*>(this);
    else if (id == __uuidof(IAudioProcessingObjectRT))
      *out = static_cast<IAudioProcessingObjectRT*>(this);
    else if (id == __uuidof(IAudioProcessingObjectConfiguration))
      *out = static_cast<IAudioProcessingObjectConfiguration*>(this);
    else if (id == __uuidof(IAudioSystemEffects) || id == __uuidof(IAudioSystemEffects2))
      *out = static_cast<IAudioSystemEffects2*>(this);
    else return E_NOINTERFACE;
    AddRef();
    return S_OK;
  }

  template <class Init> void configure(Init* init) {
    enabled = enhancementsEnabled(init->pAPOSystemEffectsProperties) &&
              settings.load() && selectedEndpoint(init->pDeviceCollection, init->pAPOEndpointProperties, settings);
  }

 public:
  // Keep per-instance callback data resident on a dedicated allocation.
  // VirtualLock has no reference count, so sharing heap pages is unsafe.
  static void* operator new(std::size_t n, const std::nothrow_t&) noexcept {
    void* p = VirtualAlloc(nullptr, n, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (p && !VirtualLock(p, n)) {
      VirtualFree(p, 0, MEM_RELEASE);
      return nullptr;
    }
    return p;
  }
  static void operator delete(void* p) noexcept { VirtualFree(p, 0, MEM_RELEASE); }
  static void operator delete(void* p, const std::nothrow_t&) noexcept { operator delete(p); }

  explicit Effect(IUnknown* outer) : controlling(outer ? outer : &inner) { ++live; }
  ~Effect() {
    connection.stop();
    --live;
  }
  IUnknown* identity() { return &inner; }
  ULONG STDMETHODCALLTYPE AddRef() override { return controlling->AddRef(); }
  ULONG STDMETHODCALLTYPE Release() override { return controlling->Release(); }
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** out) override {
    return controlling->QueryInterface(id, out);
  }
  HRESULT STDMETHODCALLTYPE GetRegistrationProperties(APO_REG_PROPERTIES** out) override {
    if (!out) return E_POINTER;
    auto p = static_cast<APO_REG_PROPERTIES*>(CoTaskMemAlloc(sizeof(APO_REG_PROPERTIES)));
    *out = p;
    if (!p) return E_OUTOFMEMORY;
    *p = {effectId, static_cast<APO_FLAG>(APO_FLAG_DEFAULT | APO_FLAG_INPLACE),
          L"SoundDeck Microphone", L"SoundDeck Studio", 1, 0, 1, 1, 1, 1, UINT32_MAX, 1,
          {__uuidof(IAudioProcessingObject)}};
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE Initialize(UINT32 size, BYTE* data) override {
    if (initialized) return APOERR_ALREADY_INITIALIZED;
    if (size && !data) return E_INVALIDARG;
    if (size == sizeof(APOInitSystemEffects2)) {
      auto* init = reinterpret_cast<APOInitSystemEffects2*>(data);
      discovery = init->InitializeForDiscoveryOnly != FALSE;
      configure(init);
    } else if (size == sizeof(APOInitSystemEffects)) {
      configure(reinterpret_cast<APOInitSystemEffects*>(data));
    } else if (size || data) {
      return E_INVALIDARG;
    }
    // A standalone instance with no endpoint metadata is pass-through only.
    initialized = true;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE IsInputFormatSupported(IAudioMediaType* other, IAudioMediaType* request,
                                                   IAudioMediaType** result) override {
    return negotiate(other, request, result);
  }
  HRESULT STDMETHODCALLTYPE IsOutputFormatSupported(IAudioMediaType* other, IAudioMediaType* request,
                                                    IAudioMediaType** result) override {
    return negotiate(other, request, result);
  }
  HRESULT STDMETHODCALLTYPE GetInputChannelCount(UINT32* out) override {
    if (!out) return E_POINTER;
    *out = format.channels;
    return format.channels ? S_OK : APOERR_NOT_INITIALIZED;
  }
  HRESULT STDMETHODCALLTYPE GetLatency(HNSTIME* time) override {
    if (!time) return E_POINTER;
    *time = static_cast<HNSTIME>(connection.latency());
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetEffectsList(GUID** ids, UINT* count, HANDLE) override {
    if (!ids || !count) return E_POINTER;
    *count = 0;
    *ids = nullptr;
    if (!enabled) return S_OK;
    *ids = static_cast<GUID*>(CoTaskMemAlloc(sizeof(GUID)));
    if (!*ids) return E_OUTOFMEMORY;
    **ids = effectId;
    *count = 1;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE Reset() override {
    connection.reset();
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE LockForProcess(UINT32 ni, APO_CONNECTION_DESCRIPTOR** in,
                                           UINT32 no, APO_CONNECTION_DESCRIPTOR** out) override {
    if (!initialized) return APOERR_NOT_INITIALIZED;
    if (format.maximum) return APOERR_APO_LOCKED;
    if (ni != 1 || no != 1) return APOERR_NUM_CONNECTIONS_INVALID;
    if (!in || !out || !*in || !*out) return E_POINTER;
    const auto maximum = (*in)->u32MaxFrameCount;
    if (!maximum || maximum > maxFrames || maximum > (*out)->u32MaxFrameCount)
      return APOERR_INVALID_OUTPUT_MAXFRAMECOUNT;
    UNCOMPRESSEDAUDIOFORMAT fmt{};
    if (!readFormat((*in)->pFormat, fmt) || !(*out)->pFormat ||
        FAILED(negotiate((*out)->pFormat, (*in)->pFormat, nullptr)) ||
        !format.configure(static_cast<unsigned>(fmt.fFramesPerSecond), fmt.dwSamplesPerFrame, maximum))
      return APOERR_INVALID_CONNECTION_FORMAT;
    if (enabled && !discovery) connection.start(settings, format);
    return Reset();
  }
  HRESULT STDMETHODCALLTYPE UnlockForProcess() override {
    if (!format.maximum) return APOERR_ALREADY_UNLOCKED;
    connection.stop();
    format = {};
    return S_OK;
  }
  SD_MIC_RT(CalcInputFrames) UINT32 STDMETHODCALLTYPE CalcInputFrames(UINT32 frames) override { return frames; }
  SD_MIC_RT(CalcOutputFrames) UINT32 STDMETHODCALLTYPE CalcOutputFrames(UINT32 frames) override { return frames; }
  SD_MIC_RT(APOProcess) void STDMETHODCALLTYPE APOProcess(
      UINT32 ni, APO_CONNECTION_PROPERTY** in, UINT32 no, APO_CONNECTION_PROPERTY** out) override {
    if (no != 1 || !out || !*out) return;
    auto& dst = **out;
    if (ni != 1 || !in || !*in || !format.maximum || !dst.pBuffer ||
        (*in)->u32ValidFrameCount > format.maximum ||
        ((*in)->u32BufferFlags != BUFFER_VALID && (*in)->u32BufferFlags != BUFFER_SILENT) ||
        (!(*in)->pBuffer && (*in)->u32BufferFlags == BUFFER_VALID && (*in)->u32ValidFrameCount)) {
      dst.u32ValidFrameCount = 0;
      dst.u32BufferFlags = BUFFER_INVALID;
      connection.reset();
      return;
    }
    const auto& src = **in;
    const auto* input = src.u32BufferFlags == BUFFER_VALID ? reinterpret_cast<const float*>(src.pBuffer) : nullptr;
    const unsigned count = src.u32ValidFrameCount;
    const bool valid = connection.process(input, reinterpret_cast<float*>(dst.pBuffer), count, format.channels);
    dst.u32ValidFrameCount = count;
    dst.u32BufferFlags = valid ? BUFFER_VALID : BUFFER_SILENT;
  }
};

class Factory final : public IClassFactory {
 public:
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** out) override {
    if (!out) return E_POINTER;
    *out = nullptr;
    if (id != IID_IUnknown && id != IID_IClassFactory) return E_NOINTERFACE;
    *out = static_cast<IClassFactory*>(this);
    AddRef();
    return S_OK;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++live; }
  ULONG STDMETHODCALLTYPE Release() override { return --live; }
  HRESULT STDMETHODCALLTYPE LockServer(BOOL lock) override {
    if (lock) AddRef(); else Release();
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE CreateInstance(IUnknown* outer, REFIID id, void** out) override {
    if (!out) return E_POINTER;
    *out = nullptr;
    if (outer && id != IID_IUnknown) return CLASS_E_NOAGGREGATION;
    auto* instance = new (std::nothrow) Effect(outer);
    if (!instance) return E_OUTOFMEMORY;
    const HRESULT hr = instance->identity()->QueryInterface(id, out);
    instance->identity()->Release();
    return hr;
  }
} factory;
}  // namespace

STDAPI DllGetClassObject(REFCLSID cls, REFIID id, void** out) {
  if (!out) return E_POINTER;
  *out = nullptr;
  return cls == effectId ? factory.QueryInterface(id, out) : CLASS_E_CLASSNOTAVAILABLE;
}

STDAPI DllCanUnloadNow() {
  return live == 0 ? S_OK : S_FALSE;
}
