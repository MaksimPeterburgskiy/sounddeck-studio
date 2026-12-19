#pragma once
#include <cstdint>
#include <memory>
#include <string>

namespace sounddeck {

// Interleaved float32. sequence counts requests, startFrame counts frames
// within a generation. qpc100ns estimates the time of the first input frame.
struct CaptureBlock {
  unsigned rate = 0, channels = 0, frames = 0;
  std::uint64_t generation = 0, sequence = 0, qpc100ns = 0, startFrame = 0;
};

struct TransportStats {
  std::uint64_t delivered = 0, missed = 0;
};

// Single I/O thread. The control connection recovers independently of read()
// and write(). Neither audio call waits for a peer or for an audio deadline.
class Transport {
 public:
  Transport();
  ~Transport();
  Transport(const Transport&) = delete;
  Transport& operator=(const Transport&) = delete;

  bool open(const std::wstring& endpointId);
  bool close();    // True only after restoring the ordinary physical microphone.
  void abandon();  // Retire this producer. Keep an armed microphone silent.
  void setSends(bool voice, bool clips);
  void setCapture(bool capture);
  void setMicMuted(bool muted);
  bool read(float* interleaved, unsigned capacityFrames, CaptureBlock& block);
  bool write(const CaptureBlock& block, const float* voice, const float* clips);
  bool connected() const;
  bool capturePaused() const;
  static bool activeSession();
  bool captureDenied() const;  // Unavailable mic permission or inactive desktop.
  TransportStats stats() const;

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

}  // namespace sounddeck
