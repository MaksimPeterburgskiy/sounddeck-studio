import { runStep } from "./spawn-command.mjs";
import { windowsSigning } from "./windows-audio.mjs";
import { reportEndpoint } from "../electron/directReports.cjs";

if (process.platform !== "win32") {
  throw new Error("Windows packaging requires Windows.");
}
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--channel" || args[1] !== "beta")) {
  throw new Error("Expected dist-win.mjs [--channel beta].");
}
const channel = args[1] || "latest";
const signing = windowsSigning(process.env);
const reportUrl = reportEndpoint(process.env.SOUNDDECK_DIRECT_REPORT_URL);
const env = {
  ...process.env,
  SOUNDDECK_NATIVE_TOOLS_OFFLINE: "1"
};
for (const name of Object.keys(env)) {
  if (/^(GITHUB_TOKEN|GH_TOKEN|GITHUB_RELEASE_TOKEN|RELEASE_TOKEN|(?:WIN_)?CSC_(?:LINK|KEY_PASSWORD))$/i.test(name)) {
    delete env[name];
  }
}

const steps = [
  ["pnpm", ["run", "clean:release"]],
  ["node", ["scripts/build-direct-mic.mjs"]],
  ["node", ["scripts/fetch-native-tools.mjs", "--platform", "win32", "--arch", "x64"], {
    SOUNDDECK_NATIVE_TOOLS_OFFLINE: ""
  }],
  ["node", ["scripts/fetch-vbcable.mjs"]],
  ["node", ["scripts/make-installer-art.mjs"]],
  ["pnpm", ["run", "build"]],
  ["pnpm", ["run", "pack:streamdeck"]],
  ["node", ["scripts/verify-vbcable.mjs"]],
  ["pnpm", [
    "exec", "electron-builder", "--win", "--x64", "--publish", "never", ...signing.args,
    ...(reportUrl ? ["--config.extraMetadata.directReportUrl=" + reportUrl] : []),
    ...(channel === "beta" ? ["--config.publish.channel=beta"] : [])
  ], signing.env],
  ["node", ["scripts/verify-windows-package.mjs", "--channel", channel, ...(signing.signed ? ["--signed"] : [])]]
];

for (const [command, stepArgs, overrides = {}] of steps) {
  await runStep(command, stepArgs, { ...env, ...overrides });
}
