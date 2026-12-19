#pragma once

#include <cstdint>
#include <memory>
#include <string>

#ifdef _WIN32
struct IMMDevice;
#endif

namespace sounddeck {

// All methods run on one host worker thread, never the APO callback. When AEC
// is disabled or voice capture stops, call stop() and bypass process entirely.
class Echo {
 public:
  Echo();
  ~Echo();
  Echo(const Echo&) = delete;
  Echo& operator=(const Echo&) = delete;

  // Empty follows the communications playback device. Success means the
  // worker started. Opening the endpoint and retrying it are asynchronous.
  bool start(const std::wstring& renderEndpointId);
  void stop();
  bool pauseCapture();  // The selected microphone has stopped publishing speech.
#ifdef _WIN32
  static bool supportsReference(IMMDevice* device);
#endif

  // 480 interleaved frames at 48 kHz, mono or stereo. Timestamp of the
  // first captured sample in QPC 100 ns units. Failure silences the block.
  bool process(float* interleaved, unsigned frames, unsigned channels,
               std::uint64_t captureTime100ns);

 private:
  struct State;
  std::unique_ptr<State> state_;
};

}  // namespace sounddeck
