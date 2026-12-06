import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BUN_RELEASES,
  BUN_VERSION,
  placeBun,
  SIDECAR_NAME,
  sha256,
  targetTriple,
} from "../desktop-bun.ts";

const ROOT = resolve(import.meta.dir, "../..");
const temps: string[] = [];
const temp = async () => {
  const d = await mkdtemp(join(tmpdir(), "epu-desktop-bun-"));
  temps.push(d);
  return d;
};
afterAll(async () => {
  for (const d of temps) await rm(d, { recursive: true, force: true });
});

/** A release archive holding `<asset>/bun`: a script that prints the pinned version. */
async function fakeRelease(asset: string): Promise<Uint8Array> {
  const src = await temp();
  await mkdir(join(src, asset));
  await writeFile(join(src, asset, "bun"), `#!/bin/sh\necho ${BUN_VERSION}\n`, { mode: 0o755 });
  const zip = Bun.spawn(["zip", "-qr", "release.zip", asset], { cwd: src });
  if ((await zip.exited) !== 0) throw new Error("zip failed");
  return new Uint8Array(await readFile(join(src, "release.zip")));
}

const TRIPLE = process.arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";

describe("the desktop app's Bun", () => {
  test("is the Bun the repository builds and tests with", async () => {
    const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
    expect(pkg.packageManager).toBe(`bun@${BUN_VERSION}`);
    const ci = await readFile(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    const versions = [...ci.matchAll(/bun-version: (\S+)/g)].map((m) => m[1]);
    expect(versions.length).toBeGreaterThan(0);
    expect(new Set(versions)).toEqual(new Set([BUN_VERSION]));
  });

  test("is pinned for x64 and arm64 Linux by its published checksum", () => {
    expect(Object.keys(BUN_RELEASES).sort()).toEqual([
      "aarch64-unknown-linux-gnu",
      "x86_64-unknown-linux-gnu",
    ]);
    for (const r of Object.values(BUN_RELEASES)) expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test("follows Tauri's target, else rustc's host", async () => {
    expect(await targetTriple({ TAURI_ENV_TARGET_TRIPLE: "aarch64-unknown-linux-gnu" })).toBe(
      "aarch64-unknown-linux-gnu",
    );
  });

  test("is refused for a target with no pinned build", async () => {
    const dir = await temp();
    await expect(placeBun({ triple: "x86_64-pc-windows-msvc", dir })).rejects.toThrow(
      "no pinned Bun build",
    );
  });

  test("an archive that does not match its checksum is never kept or unpacked", async () => {
    const dir = await temp();
    const bytes = new TextEncoder().encode("not the release");
    await expect(
      placeBun({
        triple: TRIPLE,
        dir,
        release: { asset: "bun-test", sha256: "0".repeat(64) },
        download: async () => bytes,
      }),
    ).rejects.toThrow("not the pinned");
    expect(existsSync(join(dir, ".cache"))).toBe(false);
    expect(existsSync(join(dir, `${SIDECAR_NAME}-${TRIPLE}`))).toBe(false);
  });

  test.skipIf(!Bun.which("zip") || !Bun.which("unzip"))(
    "unpacks the pinned archive as an executable sidecar, and reuses the checked archive",
    async () => {
      const dir = await temp();
      const archive = await fakeRelease("bun-test");
      const release = { asset: "bun-test", sha256: sha256(archive) };
      let downloads = 0;
      const download = async (url: string) => {
        downloads++;
        expect(url).toBe(
          `https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-test.zip`,
        );
        return archive;
      };
      const out = await placeBun({ triple: TRIPLE, dir, release, download });
      expect(out).toBe(join(dir, `${SIDECAR_NAME}-${TRIPLE}`));
      expect((await stat(out)).mode & 0o777).toBe(0o755);
      expect(existsSync(`${out}.tmp`)).toBe(false);

      await placeBun({ triple: TRIPLE, dir, release, download });
      expect(downloads).toBe(1);

      // A cached archive that no longer matches is fetched again.
      await writeFile(join(dir, ".cache", `bun-test-${BUN_VERSION}.zip`), "tampered");
      await placeBun({ triple: TRIPLE, dir, release, download });
      expect(downloads).toBe(2);
    },
  );

  test.skipIf(!Bun.which("zip") || !Bun.which("unzip"))(
    "an unpacked Bun of another version is refused",
    async () => {
      const dir = await temp();
      const src = await temp();
      await mkdir(join(src, "bun-old"));
      await writeFile(join(src, "bun-old", "bun"), "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });
      await Bun.spawn(["zip", "-qr", "r.zip", "bun-old"], { cwd: src }).exited;
      const archive = new Uint8Array(await readFile(join(src, "r.zip")));
      await expect(
        placeBun({
          triple: TRIPLE,
          dir,
          release: { asset: "bun-old", sha256: sha256(archive) },
          download: async () => archive,
        }),
      ).rejects.toThrow(`not ${BUN_VERSION}`);
      expect(existsSync(join(dir, `${SIDECAR_NAME}-${TRIPLE}`))).toBe(false);
    },
  );
});
