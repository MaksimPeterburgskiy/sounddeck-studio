#include "echo.h"

#include <algorithm>
#include <exception>

#include "processor.h"

#ifdef _WIN32
#include <windows.h>
#include <audioclient.h>
#include <avrt.h>
#include <mmdeviceapi.h>
#include <wrl/client.h>
#include <initguid.h>
#include <functiondiscoverykeys_devpkey.h>
#include <ks.h>
#include <ksmedia.h>

#include <cwctype>
#include <thread>

namespace sounddeck {
namespace {
using Microsoft::WRL::ComPtr;
using namespace aec;

std::uint64_t now100ns() {
  static const auto frequency = [] { LARGE_INTEGER f; QueryPerformanceFrequency(&f); return f.QuadPart; }();
  LARGE_INTEGER qpc;
  QueryPerformanceCounter(&qpc);
  constexpr auto scale = 1000 * ticksPerMs;
  return qpc.QuadPart / frequency * scale + qpc.QuadPart % frequency * scale / frequency;
}

struct Event {
  explicit Event(BOOL manual = FALSE) : handle(CreateEventW(nullptr, manual, FALSE, nullptr)) {}
  HANDLE handle;
  ~Event() { if (handle) CloseHandle(handle); }
};

bool isPlaybackDevice(IMMDevice* device) {
  ComPtr<IMMEndpoint> endpoint;
  EDataFlow flow;
  DWORD state;
  if (FAILED(device->QueryInterface(IID_PPV_ARGS(&endpoint))) ||
      FAILED(endpoint->GetDataFlow(&flow)) || flow != eRender ||
      FAILED(device->GetState(&state)) || state != DEVICE_STATE_ACTIVE) return false;

  // Check the adapter as well. Renaming the endpoint doesn't rename VB-CABLE.
  ComPtr<IPropertyStore> properties;
  if (FAILED(device->OpenPropertyStore(STGM_READ, &properties))) return false;
  // Users can rename their physical speakers. Identify virtual adapters
  // from the driver-supplied interface name, not the user-editable label.
  {
    PROPVARIANT value;
    PropVariantInit(&value);
    std::wstring label;
    if (SUCCEEDED(properties->GetValue(PKEY_DeviceInterface_FriendlyName, &value)) && value.vt == VT_LPWSTR && value.pwszVal)
      label = value.pwszVal;
    PropVariantClear(&value);
    std::transform(label.begin(), label.end(), label.begin(), std::towlower);
    if (label.empty() || label.find(L"vb-audio") != std::wstring::npos ||
        label.find(L"virtual cable") != std::wstring::npos ||
        label.find(L"cable input") != std::wstring::npos ||
        label.find(L"sounddeck") != std::wstring::npos) return false;
  }
  return true;
}

bool parseFormat(const WAVEFORMATEX& wave, Format& format) {
  format.sampleRate = wave.nSamplesPerSec;
  format.channels = wave.nChannels;
  if (!format.valid() || wave.nBlockAlign * 8 != wave.wBitsPerSample * wave.nChannels) return false;
  WORD tag = wave.wFormatTag;
  if (tag == WAVE_FORMAT_EXTENSIBLE) {
    if (wave.cbSize < sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX)) return false;
    const auto& ext = reinterpret_cast<const WAVEFORMATEXTENSIBLE&>(wave);
    if (ext.Samples.wValidBitsPerSample > wave.wBitsPerSample ||
        (wave.nChannels == 2 && ext.dwChannelMask && ext.dwChannelMask != KSAUDIO_SPEAKER_STEREO))
      return false;
    if (ext.SubFormat == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT) tag = WAVE_FORMAT_IEEE_FLOAT;
    else if (ext.SubFormat == KSDATAFORMAT_SUBTYPE_PCM) tag = WAVE_FORMAT_PCM;
    else return false;
  }
  if (tag == WAVE_FORMAT_IEEE_FLOAT && wave.wBitsPerSample == 32) format.encoding = Encoding::Float;
  else if (tag == WAVE_FORMAT_PCM && wave.wBitsPerSample == 16) format.encoding = Encoding::Pcm16;
  else if (tag == WAVE_FORMAT_PCM && wave.wBitsPerSample == 24) format.encoding = Encoding::Pcm24;
  else if (tag == WAVE_FORMAT_PCM && wave.wBitsPerSample == 32) format.encoding = Encoding::Pcm32;
  else return false;
  return true;
}

std::wstring deviceId(IMMDevice* device) {
  LPWSTR id = nullptr;
  if (FAILED(device->GetId(&id))) return {};
  std::wstring result(id);
  CoTaskMemFree(id);
  return result;
}

bool currentDefault(IMMDeviceEnumerator* devices, const std::wstring& id) {
  ComPtr<IMMDevice> current;
  return SUCCEEDED(devices->GetDefaultAudioEndpoint(eRender, eCommunications, &current)) &&
         deviceId(current.Get()) == id;
}

enum class Drain { empty, received, gap, disconnected };

Drain drain(IAudioCaptureClient* capture, Framer& framer) {
  for (unsigned packets = 0; packets < 64; ++packets) {
    UINT32 count = 0;
    BYTE* data = nullptr;
    DWORD flags = 0;
    UINT64 position = 0, time = 0;
    // Probe the stream itself, even on timeout. A zero packet-size hint
    // can conceal a lost endpoint. GetBuffer distinguishes an empty queue
    // from an invalidated stream without a separate size query.
    const HRESULT hr = capture->GetBuffer(&data, &count, &flags, &position, &time);
    if (hr == AUDCLNT_S_BUFFER_EMPTY) return packets ? Drain::received : Drain::empty;
    if (FAILED(hr)) return Drain::disconnected;
    const bool silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;
    const auto lastPacket = now100ns();
    const bool valid = !(flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR) && (silent || data) &&
        time <= lastPacket + 10 * blockTicks && lastPacket <= time + 10 * blockTicks &&
        framer.packet(silent ? nullptr : data, count, position, time,
                      (flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) != 0);
    if (FAILED(capture->ReleaseBuffer(count))) return Drain::disconnected;
    if (!valid) return Drain::gap;
  }
  return Drain::gap;
}

void captureEndpoint(const std::wstring& requested, Reference& reference, HANDLE quit) {
  ComPtr<IMMDeviceEnumerator> devices;
  ComPtr<IMMDevice> device;
  if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                              IID_PPV_ARGS(&devices)))) return;
  const HRESULT selected = requested.empty()
      ? devices->GetDefaultAudioEndpoint(eRender, eCommunications, &device)
      : devices->GetDevice(requested.c_str(), &device);
  if (FAILED(selected) || !isPlaybackDevice(device.Get())) return;
  const auto id = deviceId(device.Get());
  if (id.empty()) return;

  Event ready;
  ComPtr<IAudioClient> client;
  if (!ready.handle || FAILED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                                  reinterpret_cast<void**>(client.GetAddressOf())))) return;
  WAVEFORMATEX* mix = nullptr;
  if (FAILED(client->GetMixFormat(&mix)) || !mix) return;
  Format format{};
  const DWORD flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
  const bool opened = parseFormat(*mix, format) &&
      SUCCEEDED(client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, mix, nullptr));
  CoTaskMemFree(mix);
  if (!opened) return;

  ComPtr<IAudioCaptureClient> capture;
  Framer framer(reference, format);
  if (FAILED(client->SetEventHandle(ready.handle)) ||
      FAILED(client->GetService(IID_PPV_ARGS(&capture))) || FAILED(client->Start())) return;
  std::uint64_t lastPacket = now100ns(), nextCheck = 0, lostSince = 0;
  HANDLE events[] = {quit, ready.handle};
  for (;;) {
    // A healthy idle endpoint may never signal. Polling on timeout also
    // covers Windows 10 builds without event-driven loopback notifications.
    const DWORD event = WaitForMultipleObjects(2, events, FALSE, 10);
    if (event != WAIT_OBJECT_0 + 1 && event != WAIT_TIMEOUT) break;
    const auto now = now100ns();
    if (now >= nextCheck) {
      DWORD state;
      if (FAILED(device->GetState(&state)) || state != DEVICE_STATE_ACTIVE ||
          (requested.empty() && !currentDefault(devices.Get(), id))) break;
      nextCheck = now + 100 * ticksPerMs;
    }
    const auto result = drain(capture.Get(), framer);
    if (result == Drain::disconnected) break;
    if (result == Drain::gap) {
      // Drop the filter and all partial audio immediately. Reacquire timing
      // on the next trusted packet without reopening a healthy device.
      reference.invalidate();
      if (!lostSince) lostSince = now;
    } else if (result == Drain::received) {
      lastPacket = now;
      lostSince = 0;
    }
    if (lostSince) {
      // A missing packet after a gap cannot establish healthy idle.
      if (now >= lostSince + 250 * ticksPerMs) break;
      continue;
    }
    const bool idle = now > lastPacket + 3 * blockTicks;
    if (idle) framer.idle();
    reference.poll(now, idle);
  }
  reference.invalidate();
  client->Stop();
}

void run(const std::wstring& endpoint, Reference& reference, HANDLE quit) {
  if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return;
  DWORD taskIndex = 0;
  HANDLE task = AvSetMmThreadCharacteristicsW(L"Audio", &taskIndex);
  do {
    try {
      captureEndpoint(endpoint, reference, quit);
    } catch (const std::exception&) {
      // Allocation failures during device setup or resampling must close
      // the reference just like a device failure, not terminate the host.
    }
    reference.invalidate();
  } while (WaitForSingleObject(quit, 250) == WAIT_TIMEOUT);
  if (task) AvRevertMmThreadCharacteristics(task);
  CoUninitialize();
}

}  // namespace

struct Echo::State {
  aec::Reference reference;
  aec::Processor processor{reference};
  Event quit{TRUE};
  std::thread thread;
  ~State() {
    if (thread.joinable()) {
      SetEvent(quit.handle);
      thread.join();
    }
  }
};

bool Echo::start(const std::wstring& endpoint) {
  stop();
  if (endpoint.find(L'\0') != std::wstring::npos) return false;
  try {
    auto state = std::make_unique<State>();
    if (!state->quit.handle) return false;
    state->thread = std::thread(run, endpoint, std::ref(state->reference), state->quit.handle);
    state_ = std::move(state);
    return true;
  } catch (const std::exception&) {
    return false;
  }
}

bool Echo::supportsReference(IMMDevice* device) {
  ComPtr<IAudioClient> client;
  if (!device || !isPlaybackDevice(device) ||
      FAILED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                              reinterpret_cast<void**>(client.GetAddressOf())))) return false;
  WAVEFORMATEX* mix = nullptr;
  if (FAILED(client->GetMixFormat(&mix))) return false;
  Format format{};
  const bool supported = mix && parseFormat(*mix, format);
  CoTaskMemFree(mix);
  return supported;
}

bool Echo::pauseCapture() {
  return state_ && state_->processor.pauseCapture(now100ns());
}

#else
namespace sounddeck {
struct Echo::State {};
bool Echo::start(const std::wstring&) { return false; }
bool Echo::pauseCapture() { return false; }
#endif

Echo::Echo() = default;
Echo::~Echo() = default;
void Echo::stop() { state_.reset(); }

bool Echo::process(float* mic, unsigned count, unsigned channels, std::uint64_t time) {
#ifdef _WIN32
  if (state_) {
    try {
      return state_->processor.process(mic, count, channels, time, now100ns());
    } catch (const std::exception&) {
      state_->processor.reset();
    }
  }
#else
  (void)time;
#endif
  if (mic && count <= 4096 && channels <= 8) std::fill_n(mic, count * channels, 0.f);
  return false;
}

}  // namespace sounddeck
