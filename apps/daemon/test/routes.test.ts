import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Policy } from "@epu-chain/shared";
import { type Harness, PASSWORD, startDaemon } from "./helpers.ts";

let h: Harness;
let owner: string;
const RPC = "https://rpc.example.invalid/v2/very-secret-api-key-abc";

beforeAll(async () => {
  h = await startDaemon();
});
afterAll(async () => {
  await h.cleanup();
});

describe("owner flow", () => {
  test("first-run setup, then login", async () => {
    let s = await (await h.call("GET", "/api/status")).json();
    expect(s).toMatchObject({ wallet: "sealed", needsSetup: true, account: null });
    expect(
      (
        await h.call("POST", "/api/setup/keystore", {
          body: { mode: "create", name: "owner", password: "" },
        })
      ).status,
    ).toBe(400);
    const created = await h.call("POST", "/api/setup/keystore", {
      body: { mode: "create", name: "owner", password: PASSWORD },
    });
    expect(created.status).toBe(201);
    expect(
      (
        await h.call("POST", "/api/setup/keystore", {
          body: { mode: "create", name: "x", password: PASSWORD },
        })
      ).status,
    ).toBe(403);

    expect((await h.call("POST", "/api/owner/login", { body: { password: "wrong" } })).status).toBe(
      403,
    );
    const login = await h.call("POST", "/api/owner/login", { body: { password: PASSWORD } });
    owner = ((await login.json()) as { ownerToken: string }).ownerToken;
    s = await (await h.call("GET", "/api/status")).json();
    expect(s).toMatchObject({
      wallet: "locked",
      needsSetup: false,
      approvalMode: "ask",
      paused: false,
    });
  });

  test("secrets are write-only with a masked read, and never logged", async () => {
    const put = await h.call("PUT", "/api/owner/secrets/rpc.mainnet", {
      token: owner,
      body: { value: RPC },
    });
    expect(await put.json()).toEqual({ set: true, hint: "…abc" });
    expect(
      await (await h.call("GET", "/api/owner/secrets/rpc.mainnet", { token: owner })).json(),
    ).toEqual({ set: true, hint: "…abc" });
    const list = (await (await h.call("GET", "/api/owner/secrets", { token: owner })).json()) as {
      name: string;
      set: boolean;
    }[];
    expect(list.find((s) => s.name === "uniswap.tradingApiKey")?.set).toBe(false);
    expect(
      (await h.call("PUT", "/api/owner/secrets/aws.key", { token: owner, body: { value: "x" } }))
        .status,
    ).toBe(400);
    expect(JSON.stringify(h.logs)).not.toContain("very-secret");
  });

  test("tightening needs no password; loosening does, and both are logged", async () => {
    const policy = (await (
      await h.call("GET", "/api/owner/policy", { token: owner })
    ).json()) as Policy;
    const tighter = { ...policy, perTxCapUsd: policy.perTxCapUsd / 2 };
    expect(
      (await h.call("PUT", "/api/owner/policy", { token: owner, body: { policy: tighter } }))
        .status,
    ).toBe(200);
    const looser = { ...tighter, approvalMode: "autopilot" as const };
    expect(
      (await h.call("PUT", "/api/owner/policy", { token: owner, body: { policy: looser } })).status,
    ).toBe(403);
    expect(
      (
        await h.call("PUT", "/api/owner/policy", {
          token: owner,
          body: { policy: looser, password: "nope" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.call("PUT", "/api/owner/policy", {
          token: owner,
          body: { policy: looser, password: PASSWORD },
          headers: { "x-epu-source": "cli" },
        })
      ).status,
    ).toBe(200);
    const changes = h.app.store.listActivity({ types: ["policy.change"] });
    expect(changes.map((c) => [c.source, c.detail])).toEqual([
      ["cli", { loosening: true, fields: ["approvalMode"] }],
      ["ui", { loosening: false, fields: ["perTxCapUsd"] }],
    ]);
  });

  test("pause is open to anyone; resume needs the password", async () => {
    expect(await (await h.call("POST", "/api/pause")).json()).toMatchObject({ paused: true });
    expect(
      (await h.call("POST", "/api/owner/resume", { token: owner, body: { password: "nope" } }))
        .status,
    ).toBe(403);
    expect(
      await (
        await h.call("POST", "/api/owner/resume", { token: owner, body: { password: PASSWORD } })
      ).json(),
    ).toMatchObject({ paused: false });
    expect(
      h.app.store
        .listActivity({ types: ["autopilot.pause", "autopilot.resume"] })
        .map((e) => e.type),
    ).toEqual(["autopilot.resume", "autopilot.pause"]);
  });

  test("saving the policy never changes the pause; that takes pause or resume", async () => {
    const policy = h.app.policy();
    await h.call("POST", "/api/pause");
    // A page that loaded the policy before the pause saves a tighter cap.
    const stale = { ...policy, paused: false, perTxCapUsd: policy.perTxCapUsd / 2 };
    const res = await h.call("PUT", "/api/owner/policy", { token: owner, body: { policy: stale } });
    expect(res.status).toBe(200);
    expect(h.app.policy()).toMatchObject({ paused: true, perTxCapUsd: policy.perTxCapUsd / 2 });
    h.app.store.setPolicy(policy);
  });

  test("a pause during a loosening's password check is not undone", async () => {
    const policy = h.app.policy();
    const looser = { ...policy, perTxCapUsd: policy.perTxCapUsd * 2 };
    const put = h.call("PUT", "/api/owner/policy", {
      token: owner,
      body: { policy: looser, password: PASSWORD },
    });
    // The pause lands while the loosening is in flight.
    await h.call("POST", "/api/pause");
    const res = await put;
    // Either the save is refused as stale, or it is saved and the pause kept; never resumed.
    if (res.status !== 200)
      expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
        "changed while the password was checked",
      );
    const after = h.app.policy();
    h.app.store.setPolicy(policy);
    expect(after.paused).toBe(true);
  });

  test("unlock and lock move the wallet and are logged", async () => {
    expect(
      (await h.call("POST", "/api/owner/unlock", { token: owner, body: { password: "nope" } }))
        .status,
    ).toBe(403);
    expect(
      await (
        await h.call("POST", "/api/owner/unlock", { token: owner, body: { password: PASSWORD } })
      ).json(),
    ).toMatchObject({ wallet: "unlocked" });
    expect(await (await h.call("POST", "/api/lock")).json()).toMatchObject({ wallet: "locked" });
    expect(
      h.app.store.listActivity({ types: ["wallet.unlock", "wallet.lock"] }).map((e) => e.type),
    ).toEqual(["wallet.lock", "wallet.unlock"]);
  });

  test("errors never echo a secret", async () => {
    const res = await h.call("PUT", "/api/owner/chains/active", {
      token: owner,
      body: { id: "mainnet" },
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await res.text()).not.toContain("very-secret");
  });

  test("keystores list hides file paths", async () => {
    const body = await (await h.call("GET", "/api/owner/keystores", { token: owner })).json();
    expect(JSON.stringify(body)).not.toContain("/keystores/");
    expect((body as { keystores: unknown[] }).keystores.length).toBe(1);
  });
});
