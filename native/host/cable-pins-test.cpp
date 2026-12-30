#include "devices.h"

#include <cstdio>
#include <cstdlib>

#define CHECK(x) do { if (!(x)) { std::fprintf(stderr, "line %d: %s\n", __LINE__, #x); std::abort(); } } while (0)

int main() {
  using sounddeck::CablePins;
  // The extra output has the standard name, the stereo output was renamed.
  const CablePins::Pin line{L"line", L"CABLE Input (VB-Audio Virtual Cable)", false};
  const CablePins::Pin speaker{L"stereo", L"My Mix (VB-Audio Virtual Cable)", true};
  CablePins cable;
  CHECK(!cable.playbackPin());
  cable.active = {line};
  CHECK(cable.playbackPin() && cable.playbackPin()->id == line.id);
  cable.active = {line, speaker};
  CHECK(cable.playbackPin() && cable.playbackPin()->id == speaker.id);
  cable.active = {speaker, line};
  CHECK(cable.playbackPin() && cable.playbackPin()->id == speaker.id);

  // Never guess when the browser cannot identify a unique playback device.
  cable.active[1].label = speaker.label;
  CHECK(!cable.playbackPin());
  cable.active[1] = {L"other", L"Other", true};
  CHECK(!cable.playbackPin());
  cable.active[0].speaker = cable.active[1].speaker = false;
  CHECK(!cable.playbackPin());
  std::puts("VB-CABLE playback selection, renames and ambiguous devices passed");
}
