import {
  createKeystore,
  decryptKeystore,
  importPrivateKey,
  listFoundryKeystores,
  SecretName,
} from "@epu-chain/chain";
import { isTightening, samePolicy } from "@epu-chain/policy";
import { ActivityType, type Address, AppError, Hex, Policy } from "@epu-chain/shared";
import { v4Positions } from "@epu-chain/uniswap";
import { maxUint256 } from "viem";
import { z } from "zod";
import { type App, sourceOf } from "../app.ts";
import { json, type Route, readJson } from "../http.ts";
import { positionsView, savedV4Ids, setV4Ids } from "../mcp/positions.ts";
import { portfolio, requireAccount } from "../mcp/views.ts";

const Password = z.string().min(1);
const KeystoreName = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);

const SetupBody = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("create"),
    name: KeystoreName,
    password: Password,
    forkOnly: z.boolean().optional(),
  }),
  z.object({
    mode: z.literal("import"),
    name: KeystoreName,
    password: Password,
    privateKey: Hex.refine((v) => v.length === 66),
    forkOnly: z.boolean().optional(),
  }),
  z.object({
    mode: z.literal("adopt"),
    name: KeystoreName,
    password: Password,
    forkOnly: z.boolean().optional(),
  }),
]);

/** Wrong passwords cost a little extra time on top of scrypt. */
async function slowFail<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof AppError && e.code === "WrongPassword") await Bun.sleep(300);
    throw e;
  }
}

function changedFields(a: Policy, b: Policy): string[] {
  return (Object.keys(b) as (keyof Policy)[]).filter(
    (k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]),
  );
}

/** Secrets the App knows how to use, so the UI can show which are missing. */
function expectedSecrets(app: App): string[] {
  const names = new Set<string>(["uniswap.tradingApiKey", "anthropic.apiKey"]);
  for (const p of app.profiles.values()) names.add(p.rpcSecret);
  return [...names].sort();
}

export function ownerRoutes(app: App): Route[] {
  return [
    {
      method: "GET",
      path: "/api/status",
      auth: "none",
      handler: () => json({ ...app.status(), needsSetup: app.wallet.needsSetup() }),
    },
    {
      method: "POST",
      path: "/api/setup/keystore",
      auth: "none",
      handler: async ({ req }) => {
        if (!app.wallet.needsSetup()) throw new AppError("Forbidden", "setup is already complete");
        const body = await readJson(req, SetupBody);
        return json(await app.wallet.setup(body as never), 201);
      },
    },
    {
      method: "POST",
      path: "/api/owner/login",
      auth: "none",
      handler: async ({ req }) => {
        const { password } = await readJson(req, z.object({ password: Password }));
        await slowFail(app.wallet.login(password));
        return json({ ownerToken: app.tokens.issue("owner") });
      },
    },
    {
      method: "POST",
      path: "/api/owner/unlock",
      auth: "owner",
      handler: async ({ req }) => {
        const body = await readJson(
          req,
          z.object({ password: Password, minutes: z.number().positive().optional() }),
        );
        const minutes = body.minutes ?? app.policy().autoLockMinutes;
        await slowFail(app.wallet.unlock(body.password, minutes));
        app.log("wallet.unlock", sourceOf(req), { minutes });
        return json(app.status());
      },
    },
    {
      method: "POST",
      path: "/api/lock",
      auth: "none",
      handler: ({ req }) => {
        const wasUnlocked = app.wallet.state === "unlocked";
        app.wallet.lock();
        if (wasUnlocked) app.log("wallet.lock", sourceOf(req));
        return json(app.status());
      },
    },
    {
      method: "POST",
      path: "/api/pause",
      auth: "none",
      handler: ({ req }) => {
        const p = app.store.getPolicy();
        if (p && !p.paused) {
          app.store.setPolicy({ ...p, paused: true });
          app.log("autopilot.pause", sourceOf(req));
        }
        return json(app.status());
      },
    },
    {
      method: "POST",
      path: "/api/owner/resume",
      auth: "owner",
      handler: async ({ req }) => {
        const { password } = await readJson(req, z.object({ password: Password }));
        await slowFail(app.wallet.checkPassword(password));
        const p = app.policy();
        if (p.paused) {
          app.store.setPolicy({ ...p, paused: false });
          app.log("autopilot.resume", sourceOf(req));
        }
        return json(app.status());
      },
    },
    {
      method: "GET",
      path: "/api/owner/policy",
      auth: "owner",
      handler: () => json(app.policy()),
    },
    {
      method: "PUT",
      path: "/api/owner/policy",
      auth: "owner",
      handler: async ({ req }) => {
        const body = await readJson(
          req,
          z.object({ policy: Policy, password: Password.optional() }),
        );
        const current = app.policy();
        // Pause and resume have their own routes. A page holding an older copy of the policy must
        // not resume Autopilot by saving some other change.
        const next = { ...body.policy, paused: current.paused };
        if (samePolicy(current, next)) return json(current);
        const loosening = !isTightening(current, next);
        if (loosening) {
          if (!body.password)
            throw new AppError("WrongPassword", "loosening the policy needs the password");
          await slowFail(app.wallet.checkPassword(body.password));
          // A pause during the password check must not be undone by this write.
          if (!samePolicy(app.policy(), current))
            throw new AppError(
              "BadRequest",
              "the policy changed while the password was checked; review it and try again",
            );
        }
        app.store.setPolicy(next);
        app.log("policy.change", sourceOf(req), {
          loosening,
          fields: changedFields(current, next),
        });
        return json(next);
      },
    },
    {
      method: "GET",
      path: "/api/owner/secrets",
      auth: "owner",
      handler: () => {
        const vault = app.wallet.vault();
        const names = new Set([...expectedSecrets(app), ...vault.names()]);
        return json(
          [...names].sort().map((name) => {
            const parsed = SecretName.safeParse(name);
            const hint = parsed.success ? vault.hint(parsed.data) : null;
            return { name, set: hint !== null, hint: hint === null ? null : `…${hint}` };
          }),
        );
      },
    },
    {
      method: "GET",
      path: "/api/owner/secrets/:name",
      auth: "owner",
      handler: ({ params }) => {
        const name = SecretName.parse(params.name);
        const hint = app.wallet.vault().hint(name);
        return json({ set: hint !== null, hint: hint === null ? null : `…${hint}` });
      },
    },
    {
      method: "PUT",
      path: "/api/owner/secrets/:name",
      auth: "owner",
      handler: async ({ req, params }) => {
        const parsed = SecretName.safeParse(params.name);
        if (!parsed.success) throw new AppError("BadRequest", "unknown secret name");
        const { value } = await readJson(req, z.object({ value: z.string().min(1).max(4096) }));
        await app.wallet.vault().set(parsed.data, value);
        if (parsed.data.startsWith("rpc.")) app.resetChain();
        return json({ set: true, hint: `…${value.slice(-3)}` });
      },
    },
    {
      method: "DELETE",
      path: "/api/owner/secrets/:name",
      auth: "owner",
      handler: async ({ params }) => {
        const parsed = SecretName.safeParse(params.name);
        if (!parsed.success) throw new AppError("BadRequest", "unknown secret name");
        await app.wallet.vault().delete(parsed.data);
        if (parsed.data.startsWith("rpc.")) app.resetChain();
        return json({ set: false, hint: null });
      },
    },
    {
      method: "GET",
      path: "/api/owner/keystores",
      auth: "owner",
      handler: async () => {
        const known = app.store.listKeystores();
        const foundry = (await listFoundryKeystores(app.config.keystoreDir))
          .filter((k) => !known.some((r) => r.path === k.path))
          .map((k) => ({ name: k.name, address: k.address }));
        return json({ keystores: known.map(({ path: _p, ...k }) => k), foundry });
      },
    },
    {
      method: "POST",
      path: "/api/owner/keystores",
      auth: "owner",
      handler: async ({ req }) => {
        const body = await readJson(req, SetupBody);
        const opts = { dir: app.config.keystoreDir, scryptN: app.config.scryptN };
        let path: string;
        let address: Address;
        if (body.mode === "create") {
          const ref = await createKeystore(body.name, body.password, opts);
          [path, address] = [ref.path, ref.address as Address];
        } else if (body.mode === "import") {
          const ref = await importPrivateKey(body.name, body.password, body.privateKey, opts);
          [path, address] = [ref.path, ref.address as Address];
        } else {
          const ref = (await listFoundryKeystores(app.config.keystoreDir)).find(
            (k) => k.name === body.name,
          );
          if (!ref) throw new AppError("BadRequest", `no Foundry keystore named "${body.name}"`);
          [path, address] = [
            ref.path,
            (await slowFail(decryptKeystore(ref, body.password))).address,
          ];
        }
        app.store.addKeystore(
          { name: body.name, path, address, forkOnly: body.forkOnly ?? false },
          false,
        );
        return json(
          { name: body.name, address, forkOnly: body.forkOnly ?? false, active: false },
          201,
        );
      },
    },
    {
      method: "POST",
      path: "/api/owner/keystores/active",
      auth: "owner",
      handler: async ({ req }) => {
        const body = await readJson(
          req,
          z.object({ name: KeystoreName, currentPassword: Password, newPassword: Password }),
        );
        const target = app.store.listKeystores().find((k) => k.name === body.name);
        if (!target) throw new AppError("BadRequest", `no keystore named "${body.name}"`);
        const key = await slowFail(decryptKeystore(target, body.newPassword));
        await slowFail(
          app.wallet.vault().rebind(key.address, body.currentPassword, body.newPassword),
        );
        app.wallet.lock();
        app.store.setActiveKeystore(body.name);
        return json(app.status());
      },
    },
    {
      method: "GET",
      path: "/api/owner/chains",
      auth: "owner",
      handler: () => {
        const activeId = app.store.getSetting<string>("activeProfile");
        const vault = app.wallet.state === "sealed" ? null : app.wallet.vault();
        return json(
          [...app.profiles.values()].map((p) => ({
            id: p.id,
            name: p.name,
            chainId: p.chainId,
            fork: p.fork,
            explorer: p.explorer,
            nativeSymbol: p.nativeSymbol,
            router: p.uniswap.universalRouter,
            // The contracts Settings lets the owner allow or remove (Req 24.9).
            contracts: [
              { name: "Uniswap Universal Router", address: p.uniswap.universalRouter.address },
              { name: "Permit2", address: p.uniswap.permit2 },
              { name: `W${p.nativeSymbol}`, address: p.wrappedNative },
              { name: "Uniswap v3 position manager", address: p.uniswap.v3PositionManager },
              ...(p.uniswap.v4PositionManager
                ? [{ name: "Uniswap v4 PositionManager", address: p.uniswap.v4PositionManager }]
                : []),
            ],
            active: p.id === activeId,
            rpcSet: vault?.has(p.rpcSecret as never) ?? false,
          })),
        );
      },
    },
    {
      method: "PUT",
      path: "/api/owner/chains/active",
      auth: "owner",
      handler: async ({ req }) => {
        const { id } = await readJson(req, z.object({ id: z.string() }));
        await app.activate(id, sourceOf(req));
        return json(app.status());
      },
    },
    {
      method: "GET",
      path: "/api/owner/portfolio",
      auth: "owner",
      handler: async ({ url }) => {
        try {
          return json(await portfolio(app, url.searchParams.get("chain") ?? undefined));
        } catch (e) {
          if (e instanceof AppError) throw e;
          // An RPC failure says what went wrong, with Secrets removed, rather than "internal error".
          throw new AppError("UpstreamError", `could not read the portfolio: ${app.errorText(e)}`);
        }
      },
    },
    {
      method: "GET",
      path: "/api/owner/positions",
      auth: "owner",
      handler: async ({ url }) => {
        try {
          return json(await positionsView(app, url.searchParams.get("chain") ?? undefined));
        } catch (e) {
          if (e instanceof AppError) throw e;
          throw new AppError("UpstreamError", `could not read positions: ${app.errorText(e)}`);
        }
      },
    },
    {
      method: "PUT",
      path: "/api/owner/positions/v4",
      auth: "owner",
      // Replace the v4 position IDs listed for the account on the active chain (Req 24.1). An ID
      // is accepted only while the account owns it.
      handler: async ({ req }) => {
        const { ids } = await readJson(
          req,
          z.object({
            ids: z
              .array(
                z
                  .string()
                  .regex(/^\d{1,78}$/)
                  .refine((x) => BigInt(x) <= maxUint256, "a position ID is a uint256"),
              )
              .max(100),
          }),
        );
        const { client, profile } = await app.activeChain();
        const account = requireAccount(app);
        const wanted = [...new Set(ids)].map(BigInt);
        const added = wanted.filter(
          (id) => !savedV4Ids(app, profile.id, account).some((x) => x === id),
        );
        if (added.length) {
          const { notOwned } = await v4Positions(client, profile, account, added);
          if (notOwned.length) {
            throw new AppError(
              "BadRequest",
              `this account does not own v4 position ${notOwned.map(String).join(", ")}`,
            );
          }
        }
        setV4Ids(app, profile.id, account, wanted);
        return json({ ids: wanted.map(String) });
      },
    },
    {
      method: "GET",
      path: "/api/owner/activity",
      auth: "owner",
      handler: ({ url }) => {
        const types = url.searchParams
          .getAll("type")
          .filter((t) => ActivityType.safeParse(t).success);
        const since = url.searchParams.get("since");
        const limit = url.searchParams.get("limit");
        return json(
          app.store.listActivity({
            types: types as ActivityType[],
            since: since ? Number(since) : undefined,
            limit: limit ? Number(limit) : undefined,
          }),
        );
      },
    },
  ];
}
