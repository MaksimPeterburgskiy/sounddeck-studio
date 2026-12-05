import commonjs from "@rollup/plugin-commonjs";
import nodeResolve from "@rollup/plugin-node-resolve";
import replace from "@rollup/plugin-replace";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { stampManifest } from "./scripts/version.mjs";
import { transpileTypeScript } from "./typescriptTransform.mjs";

const app = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const distribution = process.env.STREAMDECK_DISTRIBUTION ?? "github";
if (!["github", "marketplace"].includes(distribution)) throw new Error("STREAMDECK_DISTRIBUTION must be github or marketplace.");
const plugin = "com.sounddeck.studio.sdPlugin";
const adaptedSdkModules = new Set();
// Build-time only: the running plugin never reads its manifest.
const manifestPath = new URL(`./${plugin}/manifest.json`, import.meta.url);
const committedManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
// The committed version is a development placeholder, not a release invariant.
if (typeof committedManifest.Version !== "string" || !/^\d+\.\d+\.\d+\.\d+$/.test(committedManifest.Version)) {
  throw new Error("Committed manifest Version must have four numeric components (x.y.z.n).");
}
// Stamp the build metadata in memory so stable and beta builds stay tree-clean.
const manifest = stampManifest(committedManifest, app.version);
if (manifest.Nodejs.Debug !== undefined && !process.env.ROLLUP_WATCH) throw new Error("Committed manifest must not enable Node debugging.");

export default {
  input: "src/plugin.ts",
  output: { file: `${plugin}/bin/plugin.js`, format: "es", sourcemap: !!process.env.ROLLUP_WATCH },
  external: (id) => id.startsWith("node:") || builtinModules.includes(id),
  plugins: [
    replace({ preventAssignment: true, __PLUGIN_VERSION__: JSON.stringify(app.version), __PLUGIN_DISTRIBUTION__: JSON.stringify(distribution) }),
    {
      name: "sdk-drm-safe-runtime",
      // The SDK otherwise reads manifest.json during registration and logs in
      // cwd()/logs. Embed metadata and redirect the existing rotating file target.
      // SDK 3.0.5 moved these modules from dist/plugin/ to dist/; accept both layouts.
      transform(source, rawId) {
        // Rollup reports Windows module ids with backslashes.
        const id = rawId.replaceAll("\\", "/");
        if (/\/@elgato\/streamdeck\/dist\/(plugin\/)?manifest\.js$/.test(id)) {
          adaptedSdkModules.add("manifest");
          return { code: `import { Version } from "./common/version.js";
            const manifest = ${JSON.stringify(manifest)};
            export function getManifest() { return manifest; }
            export function getSDKVersion() { return manifest.SDKVersion; }
            export function getSoftwareMinimumVersion() { return new Version(manifest.Software.MinimumVersion); }`, map: null };
        }
        if (/\/@elgato\/streamdeck\/dist\/(plugin\/)?logging\/index\.js$/.test(id)) {
          adaptedSdkModules.add("logging");
          if (!source.includes('dest: path.join(cwd(), "logs")')
            || !source.includes('import { cwd } from "node:process";')
            || !source.includes("new FileTarget(")) {
            throw new Error("SDK logging changed; review the DRM-safe build adaptation.");
          }
          return { code: source
            .replace('import { cwd } from "node:process";', 'import os from "node:os";')
            .replace('path.join(cwd(), "logs")', `process.platform === "darwin"
              ? path.join(os.homedir(), "Library", "Logs", "SoundDeck Studio", "streamdeck")
              : process.platform === "win32"
                ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "SoundDeck Studio", "logs", "streamdeck")
                : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "SoundDeck Studio", "logs", "streamdeck")`), map: null };
        }
        return null;
      }
    },
    {
      name: "streamdeck-typescript",
      transform(source, id) {
        if (!id.endsWith(".ts") || /[/\\]node_modules[/\\]/.test(id)) return null;
        return transpileTypeScript(source, id, !!process.env.ROLLUP_WATCH);
      }
    },
    nodeResolve({
      browser: false,
      exportConditions: ["node"],
      preferBuiltins: true,
      extensions: [".mjs", ".js", ".json", ".node", ".ts"],
    }),
    commonjs(),
    {
      name: "emit-module-package-file",
      generateBundle() {
        if (adaptedSdkModules.size !== 2) throw new Error("SDK runtime modules changed; review DRM-safe build adaptations.");
        this.emitFile({ fileName: "package.json", source: '{ "type": "module" }\n', type: "asset" });
      }
    }
  ]
};
