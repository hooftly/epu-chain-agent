import { join } from "node:path";
import { privateDir } from "./launch.ts";

/** The shim's entry point in this checkout. */
export const SHIM_ENTRY = join(import.meta.dir, "../../../shim/src/main.ts");

/**
 * Build the MCP shim once into the runtime folder and return how a Harness starts it: this Bun
 * binary running the bundled file.
 */
export function shimCommand(
  runtimeDir: string,
): () => Promise<{ command: string; args: string[] }> {
  let built: Promise<string> | null = null;
  return async () => {
    built ??= (async () => {
      const outdir = await privateDir(join(runtimeDir, "shim"));
      const result = await Bun.build({
        entrypoints: [SHIM_ENTRY],
        target: "bun",
        outdir,
        naming: "shim.js",
      });
      if (!result.success) throw new Error("could not build the MCP shim");
      return join(outdir, "shim.js");
    })();
    built.catch(() => {
      built = null;
    });
    return { command: process.execPath, args: [await built] };
  };
}

export const INSTRUCTIONS_PATH = join(import.meta.dir, "instructions.md");
export const readInstructions = () => Bun.file(INSTRUCTIONS_PATH).text();
