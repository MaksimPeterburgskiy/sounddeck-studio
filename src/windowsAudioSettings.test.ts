import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { WindowsAudioSettings, type WindowsRoute } from "./windowsAudioSettings";
import type { WindowsCableStatus } from "./lib/windowsAudio";

function renderCable(cableStatus: WindowsCableStatus, restart = false) {
  const route: WindowsRoute = {
    state: {
      backend: "windows-vbcable", endpointId: "", microphones: [], references: [], armed: false, otherUser: false,
      setupAvailable: true, cableInstalled: true, cableReady: true, restart, cableRestart: restart,
      restartMessage: restart ? cableStatus.message : ""
    },
    manual: false, status: null, cableStatus, busy: null, effectsChoice: "", notice: null,
    change: vi.fn(), goToDevices: vi.fn(), goToSettings: vi.fn()
  };
  return renderToStaticMarkup(createElement(WindowsAudioSettings, { route }));
}

it("shows the live connection status even when Windows already lists both cable devices", () => {
  for (const state of ["connecting", "retry"] as const) {
    const message = state === "connecting" ? "Connecting to VB-CABLE…" : "Output unavailable. Refresh devices.";
    const page = renderCable({ state, message });
    expect(page).toContain(message);
    expect(page).not.toContain("CABLE Output");
    expect(page).toContain("Open Devices");
  }
  expect(renderCable({ state: "ready", message: "Choose Chat Mix in your call app." })).toContain("Choose Chat Mix");
});

it("shows a single restart instruction without telling the user to start a call", () => {
  const page = renderCable({ state: "blocked", message: "Restart Windows to finish setting up VB-CABLE." }, true);
  expect(page.match(/Restart Windows/g)).toHaveLength(1);
  expect(page).not.toContain("CABLE Output");
});
