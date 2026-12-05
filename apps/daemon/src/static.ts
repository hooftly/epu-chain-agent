import { existsSync, statSync } from "node:fs";
import { join, normalize, resolve, sep } from "node:path";

/** Headers for every UI response: no framing, scripts and connections only from this origin. */
export const UI_HEADERS = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

/** Paths the API owns; the UI never answers them. */
const API_PREFIXES = ["/api/", "/mcp", "/relay/"];

/**
 * Serve the built UI from `dir`: a file if it exists inside the folder, otherwise index.html so
 * client-side routes load. Returns null for API paths or when the UI is not built.
 */
export function serveStatic(dir: string, pathname: string): Response | null {
  if (API_PREFIXES.some((p) => pathname.startsWith(p))) return null;
  const root = resolve(dir);
  const index = join(root, "index.html");
  if (!existsSync(index)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const target = resolve(root, `.${normalize(decoded)}`);
  const inside = target === root || target.startsWith(`${root}${sep}`);
  const file = inside && existsSync(target) && statSync(target).isFile() ? target : index;
  const immutable = file !== index && file.includes(`${sep}assets${sep}`);
  return new Response(Bun.file(file), {
    headers: {
      ...UI_HEADERS,
      "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-store",
    },
  });
}
