import { transpileTypeScript } from "./typescriptTransform.mjs";

// Vite 8's Oxc transform preserves standard decorators, which Node cannot yet
// execute. Use the same transform as the Rollup build for decorated actions.
export function streamDeckTestTransform() {
  return {
    name: "streamdeck-test-decorators",
    enforce: "pre",
    transform(source, id) {
      if (!id.includes("streamdeck-plugin/src/") || !source.includes("@action(")) return null;
      return transpileTypeScript(source, id, true);
    },
  };
}
