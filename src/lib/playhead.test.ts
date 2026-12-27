import { expect, it } from "vitest";
import { playheadKeyframes } from "./playhead";

it("keeps the original speed until a playing voice reaches the end of a shortened waveform", () => {
  expect(playheadKeyframes(0.5, 2.5, 1)).toEqual([
    { transform: "translateX(50%)" },
    { transform: "translateX(100%)", offset: 0.25 },
    { transform: "translateX(100%)" }
  ]);
});
