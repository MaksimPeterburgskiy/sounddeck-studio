import { defineConfig } from "vitest/config";
import { streamDeckTestTransform } from "./streamdeck-plugin/testTransform.mjs";
import react from "@vitejs/plugin-react";

// Fontsource also lists legacy woff copies, which Electron's Chromium never loads.
const woff2Only = {
  name: "woff2-only",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (/@fontsource.*\.css$/.test(id)) return code.replace(/, url\([^)]+\.woff\) format\('woff'\)/g, "");
  }
};

export default defineConfig({
  base: "./",
  // The bundled fonts' OFL text has to ship with them.
  build: { license: { fileName: "licenses.md" } },
  // Keep ORT's JS module external to its library bundle; its WASM is served by IPC.
  resolve: { conditions: ["onnxruntime-web-use-extern-wasm", "module", "browser", "development|production"] },
  worker: { format: "es" },
  plugins: [react(), streamDeckTestTransform(), woff2Only],
  server: {
    port: 5173,
    strictPort: true
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "electron/**/*.test.mjs", "scripts/**/*.test.mjs", "streamdeck-plugin/src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      // Coverage is scoped to the tested library and electron helper modules;
      // main.tsx and main.cjs join once they have direct suites of their own.
      include: [
        "src/lib/**/*.ts",
        "electron/directMic.cjs",
        "electron/directReportFormat.cjs",
        "electron/directReports.cjs",
        "electron/windowsAudio.cjs",
        "electron/linuxAudio.cjs",
        "electron/ffmpegArgs.cjs",
        "electron/startupSettings.cjs",
        "electron/hotkeys.cjs",
        "electron/linuxHotkeys.cjs",
        "electron/waylandHotkeys.cjs",
        "electron/shortcutPortal.cjs",
        "electron/mediaFiles.cjs",
        "electron/processTree.cjs",
        "electron/security.cjs",
        "electron/shutdownLifecycle.cjs",
        "electron/updateChannel.cjs",
        "electron/updateInstallLifecycle.cjs"
      ],
      // devBridge is the browser-only stub bridge; its API surface is pinned
      // by the preload contract test, but its placeholder bodies never run.
      exclude: ["src/lib/testing/**", "src/**/*.test.ts", "src/lib/devBridge.ts"],
      thresholds: {
        // Ratchet: raise these as coverage grows; never lower them.
        // (Measured July 2026: 91.5 / 83.7 / 95.5 / 93.9.)
        statements: 90,
        branches: 82,
        functions: 93,
        lines: 92
      }
    }
  }
});
