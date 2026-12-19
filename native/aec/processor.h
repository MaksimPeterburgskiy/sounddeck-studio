#pragma once

#include "reference.h"

namespace sounddeck::aec {

// The same path is used by the native worker and the offline fixture runner.
class Processor {
 public:
  explicit Processor(Reference& reference);
  ~Processor();
  void reset();
  bool pauseCapture(std::uint64_t now);
  bool process(float* mic, unsigned count, unsigned channels,
               std::uint64_t captureTime, std::uint64_t now);

 private:
  struct State;
  Reference& reference_;
  std::unique_ptr<State> state_;
};

}  // namespace sounddeck::aec
