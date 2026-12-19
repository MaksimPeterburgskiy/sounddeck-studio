#pragma once
#include "audio-bridge.h"

namespace sounddeck::wire {
// Inherited anonymous pipes only. 16-byte little endian header, fixed-size
// payload per kind. Keep aligned with electron/directMic.cjs.
enum Kind : std::uint32_t { input = 1, mix = 2, configure = 3, status = 4, restore = 5 };
struct Header {
  std::uint32_t kind, revision, generation, sequence;
};
enum ConfigBits : unsigned { capture = 1, voice = 2, clips = 4, echo = 8, lease = 16 };
enum StatusBits : unsigned { waiting = 1, active = 2, reconnecting = 3, unavailable = 4,
                             listening = 8, echoActive = 16, echoUnavailable = 32 };
enum Problem : unsigned { none, authorization, endpoint, effect, muted, reference, late };
struct Config { Header header; char referenceId[64]; };
// The renderer and main process may stall independently. Date.now() on
// either side compares with this Unix millisecond timestamp from the host.
struct Input { Header header; AudioLane samples; std::uint64_t sentAtMs = 0; };
struct Mix { Header header; AudioLane voice, clips; };
static_assert(sizeof(Header) == 16 && sizeof(Config) == 80 && sizeof(Input) == 3864 && sizeof(Mix) == 7696);
}  // namespace sounddeck::wire
