import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveStatic } from "../src/static.ts";

describe("serving the built UI", () => {
  let root: string;
  let dist: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "epu-chain-static-"));
    dist = join(root, "dist");
    await mkdir(join(dist, "assets"), { recursive: true });
    await writeFile(join(dist, "index.html"), "<!doctype html><title>ui</title>");
    await writeFile(join(dist, "assets", "app-abc.js"), "console.log(1)");
    await writeFile(join(root, "secret.txt"), "outside the UI folder");
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("index.html, with a strict content security policy and no caching", async () => {
    const res = serveStatic(dist, "/") as Response;
    expect(await res.text()).toContain("<title>ui</title>");
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("hashed assets are served and cached", async () => {
    const res = serveStatic(dist, "/assets/app-abc.js") as Response;
    expect(await res.text()).toBe("console.log(1)");
    expect(res.headers.get("cache-control")).toContain("immutable");
  });

  test("client-side routes fall back to index.html", async () => {
    const res = serveStatic(dist, "/conversations/abc") as Response;
    expect(await res.text()).toContain("<title>ui</title>");
  });

  test("paths outside the folder never leave it", async () => {
    for (const p of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/../../secret.txt"]) {
      const res = serveStatic(dist, p) as Response;
      expect(await res.text()).not.toContain("outside the UI folder");
    }
    expect(serveStatic(dist, "/%E0%A4%A")).toBeNull();
  });

  test("API paths and an unbuilt UI are not served", () => {
    expect(serveStatic(dist, "/api/status")).toBeNull();
    expect(serveStatic(dist, "/mcp")).toBeNull();
    expect(serveStatic(dist, "/relay/anthropic/v1/messages")).toBeNull();
    expect(serveStatic(join(root, "missing"), "/")).toBeNull();
  });
});
