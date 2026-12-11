// The pack lifecycle entry plain Node runs (prepack/postpack in package.json): the map logic itself is typed in
// pack-maps.ts, which the contract tests import directly; this shim only resolves the .ts import for this Node.
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL) {
      return nextResolve(specifier.replace(/\.js$/, ".ts"), context);
    }
    return nextResolve(specifier, context);
  },
});

const { scrubMaps, restoreMaps } = await import("./pack-maps.js");

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const action = process.argv[2];
if (action === "scrub") scrubMaps(dist);
else if (action === "restore") restoreMaps(dist);
else throw new Error(`usage: pack-maps.mjs scrub|restore (got ${String(action)})`);
