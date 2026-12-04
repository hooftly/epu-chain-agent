import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAppError } from "@epu-chain/shared";
import { Store } from "../src/store/db.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "epu-chain-store-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("Store.open", () => {
  test("creates schema version 1 in an owner-only file", async () => {
    const path = join(dir, "a", "app.db");
    const store = Store.open(path);
    const tables = store.db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((r) => r.name);
    expect(tables).toEqual([
      "activity",
      "conversations",
      "keystores",
      "messages",
      "meta",
      "pending_actions",
      "settings",
      "tool_records",
    ]);
    store.close();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    Store.open(path).close();
  });

  test("refuses another schema version and keeps the data", () => {
    const path = join(dir, "old.db");
    const old = new Database(path, { create: true });
    old.exec(
      "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '0');",
    );
    old.exec("CREATE TABLE precious (x TEXT); INSERT INTO precious VALUES ('keep me');");
    old.close();
    try {
      Store.open(path);
      throw new Error("expected refusal");
    } catch (e) {
      expect(isAppError(e)).toBe(true);
      expect(String((e as Error).message)).toContain("move or delete that file yourself");
    }
    const check = new Database(path);
    expect(check.query<{ x: string }, []>("SELECT x FROM precious").get()?.x).toBe("keep me");
    check.close();
  });

  test("refuses a database with tables but no version", () => {
    const path = join(dir, "foreign.db");
    const db = new Database(path, { create: true });
    db.exec("CREATE TABLE something (x TEXT)");
    db.close();
    expect(() => Store.open(path)).toThrow();
  });
});

describe("activity", () => {
  test("rejects details that contain a vault value", () => {
    const store = Store.open(":memory:");
    store.setSecretSource(() => ["https://rpc.example/secret-key-123"]);
    expect(() =>
      store.addActivity({
        type: "policy.change",
        source: "ui",
        detail: { note: "x https://rpc.example/secret-key-123" },
      }),
    ).toThrow();
    store.addActivity({ type: "policy.change", source: "ui", detail: { loosening: false } });
    expect(store.listActivity().map((e) => e.detail)).toEqual([{ loosening: false }]);
  });

  test("filters by type and time, newest first, and sums submitted outflows", () => {
    const store = Store.open(":memory:");
    store.addActivity({ type: "wallet.lock", source: "cli", at: 1 });
    store.addActivity({ type: "action.submitted", source: "ui", at: 2, usdOut: 10.5 });
    store.addActivity({ type: "action.submitted", source: "autopilot", at: 3, usdOut: 4.5 });
    store.addActivity({ type: "action.confirmed", source: "daemon", at: 4, usdOut: 4.5 });
    expect(store.listActivity({ types: ["action.submitted"] }).map((e) => e.at)).toEqual([3, 2]);
    expect(store.listActivity({ since: 3 }).length).toBe(2);
    expect(store.listActivity({ limit: 1 })[0]?.type).toBe("action.confirmed");
    expect(store.spentSince(0)).toBe(15);
    expect(store.spentSince(3)).toBe(4.5);
  });

  test("the source column only takes known sources", () => {
    const store = Store.open(":memory:");
    expect(() => store.addActivity({ type: "wallet.lock", source: "hacker" as never })).toThrow();
  });
});

describe("keystores and settings", () => {
  test("one active keystore at a time", () => {
    const store = Store.open(":memory:");
    const a = {
      name: "a",
      path: "/k/a",
      address: "0x00000000000000000000000000000000000000a1" as const,
      forkOnly: false,
    };
    const b = { ...a, name: "b", path: "/k/b", forkOnly: true };
    store.addKeystore(a, true);
    store.addKeystore(b, true);
    expect(store.activeKeystore()?.name).toBe("b");
    store.setActiveKeystore("a");
    expect(store.listKeystores().map((k) => [k.name, k.active, k.forkOnly])).toEqual([
      ["a", true, false],
      ["b", false, true],
    ]);
    expect(() => store.setActiveKeystore("missing")).toThrow();
    expect(store.activeKeystore()?.name).toBe("a");
  });

  test("settings round-trip JSON with bigints as strings", () => {
    const store = Store.open(":memory:");
    store.setSetting("x", { n: 5n, s: "y" });
    expect(store.getSetting("x")).toEqual({ n: "5", s: "y" });
    store.setSetting("x", 1);
    expect(store.getSetting<number>("x")).toBe(1);
    expect(store.getPolicy()).toBeNull();
  });
});
