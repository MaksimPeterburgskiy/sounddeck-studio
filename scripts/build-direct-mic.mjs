import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cross = process.argv.includes("--mingw");
// In an MSVC developer shell Ninja uses the selected compiler target. Only
// Visual Studio generators support an explicit -A platform on Windows.
const generator = process.env.CMAKE_GENERATOR || "";
const platform = !generator || /^Visual Studio /i.test(generator) ? ["-A", "x64"] : [];
if (process.platform !== "win32" && !cross) throw new Error("Use Windows x64 or pass --mingw for a Windows cross build.");
const root = fileURLToPath(new URL("../", import.meta.url));
const build = path.join(root, "tmp", cross ? "direct-build-mingw" : "direct-build");
const destination = path.join(root, "tmp", "native-tools", "win32-x64");
const outputs = ["audio-cable-capture-demand.exe", "SoundDeckHost.exe", "SoundDeckMic.dll", "SoundDeckAudioSetup.exe", "WebRTC-NOTICES.txt"]
  .map((name) => path.join(destination, name));
const run = (tool, ...args) => execFileSync(tool, args, { cwd: root, stdio: "inherit", windowsHide: true });
mkdirSync(destination, { recursive: true });
try {
  run("cmake", "-S", "native", "-B", build, "-DSOUNDDECK_DIRECT_MIC=ON", "-DBUILD_TESTING=ON", "-DCMAKE_BUILD_TYPE=Release",
    ...(cross ? ["-G", "Ninja", "-DCMAKE_SYSTEM_NAME=Windows", "-DCMAKE_C_COMPILER=x86_64-w64-mingw32-gcc",
      "-DCMAKE_CXX_COMPILER=x86_64-w64-mingw32-g++"] : platform));
  run("cmake", "--build", build, "--config", "Release", "--parallel", process.env.CMAKE_BUILD_PARALLEL_LEVEL || "4");
  if (!cross) run("ctest", "--test-dir", build, "-C", "Release", "--output-on-failure");
  run("cmake", "--install", build, "--config", "Release", "--prefix", destination);
  for (const file of outputs) if (!statSync(file).size) throw new Error(`Missing native audio artifact: ${file}`);
} catch (error) {
  for (const file of outputs) rmSync(file, { force: true });
  throw error;
}
