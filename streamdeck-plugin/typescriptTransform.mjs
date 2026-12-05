import { transform } from "esbuild";

// Lower standard action decorators for the Stream Deck Node runtime and Vitest.
export async function transpileTypeScript(source, id, sourcemap) {
  const { code, map } = await transform(source, {
    loader: "ts",
    target: "es2022",
    sourcefile: id,
    sourcemap,
  });
  return { code, map: map || null };
}
