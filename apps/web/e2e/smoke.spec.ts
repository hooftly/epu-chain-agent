import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import {
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  maxUint256,
  numberToHex,
  parseAbi,
  parseUnits,
} from "viem";

// Must match PASSWORD in the daemon's test helpers.
const PASSWORD = "owner password";
// Set EPU_E2E_SHOTS to a folder to save a screenshot at each step.
const shots = process.env.EPU_E2E_SHOTS;
// The fork serve.ts starts, one port above the app.
const forkUrl = `http://127.0.0.1:${Number(process.env.EPU_E2E_PORT ?? 4987) + 1}`;

/** The fork profile's tokens, with the storage slot of each token's balance mapping. */
const FUNDS = [
  {
    symbol: "WETH",
    address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    slot: 3n,
    decimals: 18,
    amount: "2",
  },
  {
    symbol: "USDC",
    address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    slot: 9n,
    decimals: 6,
    amount: "5000",
  },
  {
    symbol: "USDT",
    address: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    slot: 2n,
    decimals: 6,
    amount: "2500",
  },
  {
    symbol: "DAI",
    address: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
    slot: 2n,
    decimals: 18,
    amount: "1500",
  },
  {
    symbol: "WBTC",
    address: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599",
    slot: 0n,
    decimals: 8,
    amount: "0.05",
  },
  {
    symbol: "UNI",
    address: "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984",
    slot: 4n,
    decimals: 18,
    amount: "250",
  },
  {
    symbol: "LINK",
    address: "0x514910771AF9Ca656af840dff83E8264EcF986CA",
    slot: 1n,
    decimals: 18,
    amount: "150",
  },
  {
    symbol: "wstETH",
    address: "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0",
    slot: 0n,
    decimals: 18,
    amount: "1.5",
  },
  {
    symbol: "AAVE",
    address: "0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9",
    slot: 0n,
    decimals: 18,
    amount: "12",
  },
] as const;

/** Set `account`'s balance of each token on the fork by writing its balance slot. */
async function fund(account: `0x${string}`) {
  for (const t of FUNDS) {
    const key = keccak256(
      encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [account, t.slot]),
    );
    const value = numberToHex(parseUnits(t.amount, t.decimals), { size: 32 });
    const res = await fetch(forkUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "anvil_setStorageAt",
        params: [t.address, key, value],
      }),
    });
    expect(((await res.json()) as { error?: unknown }).error).toBeUndefined();
  }
}

test("sign in, chat, see a quote and a chart, approve a swap on the fork, see it in Activity", async ({
  page,
}) => {
  const shot = (name: string) =>
    shots ? page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }) : undefined;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await shot("1-sign-in");
  await page.getByLabel("Keystore password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Locked", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "New conversation" }).click();
  const claude = page.getByRole("listitem").filter({ hasText: "Claude subscription" });
  // A subscription runs the CLI's default model unless the owner picks one.
  await expect(claude.getByLabel("Model")).toHaveValue("");
  await claude.getByLabel("Model").selectOption("opus");
  await claude.getByRole("button", { name: "Start" }).click();
  await expect(page.locator(".chat-head")).toContainText("claude-code · opus");
  await shot("2-new-conversation");

  const composer = page.getByPlaceholder("Message the agent");

  await composer.fill("Quote 0.02 ETH to USDC");
  await composer.press("Enter");
  await expect(page.getByText("Got a quote")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/Minimum after/)).toBeVisible();
  await expect(page.getByText("Here is the quote.", { exact: false })).toBeVisible();
  await shot("3-quote");

  await expect(composer).toBeEnabled();
  await composer.fill("Chart my allocation");
  await composer.press("Enter");
  const chart = page.locator("figure.chart");
  await expect(chart).toBeVisible({ timeout: 60_000 });
  await expect(chart.getByText(/^Source:/)).toBeVisible();
  await expect(chart.locator("svg.recharts-surface")).toBeVisible();
  // The reply that follows a tool call is listed after its card.
  const reply = page.getByText("Here is your allocation.");
  const [replyBox, chartBox] = [await reply.boundingBox(), await chart.boundingBox()];
  expect((replyBox?.y ?? 0) > (chartBox?.y ?? 0)).toBe(true);
  await expect(page.getByRole("navigation").getByText("Quote 0.02 ETH to USDC")).toBeVisible();
  await shot("4-chart");

  await composer.fill("Swap 0.02 ETH to USDC");
  await composer.press("Enter");
  const card = page.locator("main section.approval");
  await expect(card.getByText("Awaiting your approval")).toBeVisible({ timeout: 90_000 });
  await expect(card.getByText("Within your policy")).toBeVisible();
  await expect(card.getByText(/Simulation at block .*: passed/)).toBeVisible();
  await shot("5-approval");
  await card.getByRole("button", { name: "Approve" }).click();
  await card.getByLabel("Wallet password").fill(PASSWORD);
  await card.getByRole("button", { name: "Sign and send" }).click();
  await expect(card.getByText("Confirmed", { exact: true })).toBeVisible({ timeout: 90_000 });
  await shot("6-confirmed");

  await page.getByRole("button", { name: "Activity" }).click();
  await expect(page.getByText("action.confirmed")).toBeVisible();
  await expect(page.getByText("action.approved")).toBeVisible();
  await expect(page.getByText(/swap 0\.02 ETH → [\d.]+ USDC/)).toBeVisible();
  // The confirmed swap shows in the portfolio.
  await expect(page.locator("aside .holdings").getByText("USDC")).toBeVisible({ timeout: 15_000 });
  await shot("7-activity");
  // On a wide window the table uses the whole column, and only the detail column wraps.
  await page.setViewportSize({ width: 2048, height: 1039 });
  const table = page.locator("table.activity");
  const [tableBox, columnBox] = [
    await table.boundingBox(),
    await page.locator("main").boundingBox(),
  ];
  expect(tableBox?.width ?? 0).toBeGreaterThan((columnBox?.width ?? 0) - 80);
  const wrapped = await table.locator("td:not(:nth-child(4))").evaluateAll((cells) =>
    cells
      .filter((c) => {
        // A text node laid out over more than one line has a rectangle for each line.
        const range = c.ownerDocument.createRange();
        const walk = c.ownerDocument.createTreeWalker(c, 4 /* NodeFilter.SHOW_TEXT */);
        for (let t = walk.nextNode(); t; t = walk.nextNode()) {
          range.selectNodeContents(t);
          if (range.getClientRects().length > 1) return true;
        }
        return false;
      })
      .map((c) => c.textContent ?? ""),
  );
  expect(wrapped).toEqual([]);
  await shot("7-activity-wide");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page
    .getByRole("navigation")
    .getByRole("button", { name: /Settings/ })
    .click();
  await page.getByRole("tab", { name: "Policy" }).click();
  await expect(page.getByLabel("Autopilot liquidity deposits a day (USD)")).toHaveValue("1000");
  await shot("8-settings-policy");
});

test("the chain list follows RPC URLs saved or deleted in Secrets", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByLabel("Keystore password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page
    .getByRole("navigation")
    .getByRole("button", { name: /Settings/ })
    .click();
  const ethereum = page.getByRole("listitem").filter({ hasText: "mainnet · RPC" });
  await expect(ethereum).toContainText("RPC set");

  await page.getByRole("tab", { name: "Secrets" }).click();
  await page.getByRole("button", { name: "Delete RPC URL · mainnet", exact: true }).click();
  await page.getByRole("tab", { name: "Chains" }).click();
  await expect(ethereum).toContainText("RPC not set");
  await expect(ethereum.getByRole("button", { name: "Use" })).toBeDisabled();

  await page.getByRole("tab", { name: "Secrets" }).click();
  await page.getByLabel("RPC URL · mainnet", { exact: true }).fill("http://127.0.0.1:9/");
  await page
    .getByRole("listitem")
    .filter({ has: page.getByLabel("RPC URL · mainnet", { exact: true }) })
    .getByRole("button", { name: "Save" })
    .click();
  await page.getByRole("tab", { name: "Chains" }).click();
  await expect(ethereum).toContainText("RPC set");
  await expect(ethereum.getByRole("button", { name: "Use" })).toBeEnabled();
});

test("the wallet panel says when it lists only some holdings, and the Portfolio page lists them all", async ({
  page,
}) => {
  const shot = (name: string) =>
    shots ? page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }) : undefined;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByLabel("Keystore password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  const panel = page.getByRole("complementary", { name: "Wallet" });
  const listed = panel.locator(".holdings li");
  await expect(listed.first()).toBeVisible({ timeout: 30_000 });
  // ETH, and USDC after the first test's swap: everything fits, so there is no button.
  await expect(panel.getByRole("button", { name: /View all/ })).toHaveCount(0);

  const status = (await (await page.request.get("/api/status")).json()) as {
    account: `0x${string}`;
  };
  await fund(status.account);
  await panel.getByRole("button", { name: "Refresh portfolio" }).click();
  const viewAll = panel.getByRole("button", { name: "View all 10 assets" });
  await expect(viewAll).toBeVisible({ timeout: 30_000 });
  await expect(listed).toHaveCount(6);
  await shot("9-panel-view-all");

  await viewAll.click();
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "Portfolio" })).toBeVisible();
  const rows = main.locator("table.portfolio-table tbody tr");
  await expect(rows).toHaveCount(10);
  for (const symbol of ["ETH", ...FUNDS.map((t) => t.symbol)]) {
    await expect(
      rows.filter({ has: page.getByRole("cell", { name: symbol, exact: true }) }),
    ).toHaveCount(1);
  }
  const usdc = rows.filter({ has: page.getByRole("cell", { name: "USDC", exact: true }) });
  await expect(usdc.locator("td").nth(1)).toHaveText("5,000 USDC");
  await expect(
    main.getByText(
      "Counts ETH and the 9 tokens this app tracks on Ethereum (local fork): WETH, USDC, USDT, DAI, WBTC, UNI, LINK, wstETH, AAVE. Other tokens in this wallet are not shown.",
    ),
  ).toBeVisible();
  await expect(main.getByText(/^Prices: Uniswap v3 spot prices/)).toBeVisible();
  await shot("10-portfolio-page");

  await main.getByRole("button", { name: "Back" }).click();
  await expect(main.getByRole("heading", { name: "Portfolio" })).toHaveCount(0);

  // The left column's link opens the page whether or not the panel's list is cut.
  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Portfolio", exact: true })
    .click();
  await expect(rows).toHaveCount(10);
});

test("a saved recipient is labelled on the send card; an unsaved one is marked", async ({
  page,
}) => {
  const shot = (name: string) =>
    shots ? page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }) : undefined;
  const friend = "0x00000000000000000000000000000000000f7e4d";
  const stranger = "0x0000000000000000000000000000000000057a9e";
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByLabel("Keystore password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Locked", { exact: true })).toBeVisible();

  // Saving a recipient loosens the policy, so it asks for the password.
  await page
    .getByRole("navigation")
    .getByRole("button", { name: /Settings/ })
    .click();
  await page.getByRole("tab", { name: "Policy" }).click();
  await expect(page.getByText("No saved recipients.")).toBeVisible();
  await page.getByLabel("Label").fill("Friend");
  await page.getByLabel("Address", { exact: true }).fill(friend);
  await page.getByRole("button", { name: "Add to draft" }).click();
  await page.getByRole("button", { name: "Save policy" }).click();
  await expect(page.getByText("This loosens your policy.")).toBeVisible();
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(page.locator(".address-book").getByText("Friend")).toBeVisible();
  await shot("11-address-book");

  await page.getByRole("button", { name: "New conversation" }).click();
  await page
    .getByRole("listitem")
    .filter({ hasText: "Claude subscription" })
    .getByRole("button", { name: "Start" })
    .click();
  const composer = page.getByPlaceholder("Message the agent");

  await composer.fill(`Send 0.01 ETH to ${friend}`);
  await composer.press("Enter");
  const saved = page.locator("main section.approval").first();
  await expect(saved.getByText("Awaiting your approval")).toBeVisible({ timeout: 60_000 });
  await expect(saved.locator(".approval-title")).toContainText("Send0.01 ETHFriend");
  await expect(saved.getByText("Saved as")).toBeVisible();
  await expect(saved.getByText("Within your policy")).toBeVisible();
  await shot("12-send-saved");
  await saved.getByRole("button", { name: "Approve" }).click();
  await saved.getByLabel("Wallet password").fill(PASSWORD);
  await saved.getByRole("button", { name: "Sign and send" }).click();
  await expect(saved.getByText("Confirmed", { exact: true })).toBeVisible({ timeout: 90_000 });

  await expect(composer).toBeEnabled();
  await composer.fill(`Send 0.01 ETH to ${stranger}`);
  await composer.press("Enter");
  const unsaved = page.locator("main section.approval").nth(1);
  await expect(unsaved.getByText("Awaiting your approval")).toBeVisible({ timeout: 60_000 });
  await expect(unsaved.getByText("not saved")).toBeVisible();
  await expect(unsaved.getByText(/not in your address book/)).toBeVisible();
  await shot("13-send-unsaved");
  await unsaved.getByRole("button", { name: "Reject" }).click();
  await expect(unsaved.getByText("Rejected", { exact: true })).toBeVisible();
});

/** Call the fork's JSON-RPC and return the result, failing the test on an error. */
async function forkRpc(method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(forkUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: unknown; error?: unknown };
  expect(body.error).toBeUndefined();
  return body.result;
}

/** Send from an impersonated account on the fork and wait until it is mined. */
async function forkSend(from: string, to: string, data: `0x${string}`) {
  const hash = await forkRpc("eth_sendTransaction", [{ from, to, data }]);
  for (let i = 0; i < 100; i++) {
    const receipt = (await forkRpc("eth_getTransactionReceipt", [hash])) as {
      status: string;
    } | null;
    if (receipt) {
      expect(receipt.status).toBe("0x1");
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("transaction not mined");
}

test("the Portfolio page lists a liquidity position with its range", async ({ page }) => {
  const shot = (name: string) =>
    shots ? page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }) : undefined;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByLabel("Keystore password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  const status = (await (await page.request.get("/api/status")).json()) as {
    account: `0x${string}`;
  };

  // An impersonated funder mints a v3 USDC/WETH 0.05% position to the account, ±600 ticks
  // around the pool's tick.
  const funder = "0x00000000000000000000000000000000000f0bde";
  const [usdc, weth] = [FUNDS[1], FUNDS[0]];
  const npm = "0xC36442b4a4522E871399CD717aBDD847Ab11FE88";
  await forkRpc("anvil_impersonateAccount", [funder]);
  await forkRpc("anvil_setBalance", [funder, numberToHex(10n ** 19n)]);
  for (const t of [usdc, weth]) {
    const key = keccak256(
      encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [funder, t.slot]),
    );
    await forkRpc("anvil_setStorageAt", [
      t.address,
      key,
      numberToHex(parseUnits("10000", t.decimals), { size: 32 }),
    ]);
    await forkSend(
      funder,
      t.address,
      encodeFunctionData({
        abi: parseAbi(["function approve(address, uint256) returns (bool)"]),
        functionName: "approve",
        args: [npm, maxUint256],
      }),
    );
  }
  const slot0 = (await forkRpc("eth_call", [
    { to: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640", data: "0x3850c7bd" },
    "latest",
  ])) as string;
  // slot0's second word is the tick, an int24 sign-extended to 256 bits.
  const tick = Number(BigInt.asIntN(256, BigInt(`0x${slot0.slice(66, 130)}`)));
  const near = (t: number) => Math.round(t / 10) * 10;
  await forkSend(
    funder,
    npm,
    encodeFunctionData({
      abi: parseAbi([
        "struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }",
        "function mint(MintParams params) payable returns (uint256, uint128, uint256, uint256)",
      ]),
      functionName: "mint",
      args: [
        {
          token0: usdc.address,
          token1: weth.address,
          fee: 500,
          tickLower: near(tick - 600),
          tickUpper: near(tick + 600),
          amount0Desired: parseUnits("3000", 6),
          amount1Desired: parseUnits("1", 18),
          amount0Min: 0n,
          amount1Min: 0n,
          recipient: status.account,
          deadline: BigInt(Math.floor(Date.now() / 1000) + 3_600),
        },
      ],
    }),
  );

  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Portfolio", exact: true })
    .click();
  const section = page.getByRole("region", { name: "Liquidity positions" });
  const position = section.locator("li.position");
  await expect(position).toHaveCount(1, { timeout: 30_000 });
  await expect(position.locator("strong")).toHaveText("WETH/USDC");
  await expect(position.getByText("in range", { exact: true })).toBeVisible();
  await expect(position.getByText("0.05% fee")).toBeVisible();
  await expect(position.getByRole("img", { name: /^Range .* USDC per WETH; now / })).toBeVisible();
  await expect(page.getByText(/Wallet \$[\d,.]+ · Liquidity positions \$[\d,.]+/)).toBeVisible();
  await shot("14-positions");

  // A v4 position the account does not own is refused.
  await section.getByPlaceholder("v4 position ID").fill("1");
  await section.getByRole("button", { name: "Add" }).click();
  await expect(section.getByText("this account does not own v4 position 1")).toBeVisible();
});

test("a liquidity position opened from the chat is approved on its card and listed", async ({
  page,
}) => {
  const shot = (name: string) =>
    shots ? page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }) : undefined;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByLabel("Keystore password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "New conversation" }).click();
  await page
    .getByRole("listitem")
    .filter({ hasText: "Claude subscription" })
    .getByRole("button", { name: "Start" })
    .click();
  const composer = page.getByPlaceholder("Message the agent");
  await composer.fill("Provide 0.5 WETH and USDC liquidity");
  await composer.press("Enter");

  const card = page.locator("main section.approval").first();
  await expect(card.getByText("Awaiting your approval")).toBeVisible({ timeout: 60_000 });
  await expect(card.locator(".approval-title")).toContainText("OpenWETH/USDC 0.05%v3 position");
  // 0.5 WETH and the USDC to match is over the $1,000 Autopilot deposit limit: shown, but the
  // owner may approve it.
  await expect(
    card.getByText(/^Above what Autopilot may deposit into liquidity in a day/),
  ).toBeVisible();
  await expect(card.getByText(/^[\d,.]+ USDC per WETH\. The pool's /)).toBeVisible();
  await expect(card.getByText("this account only, which receives the position NFT")).toBeVisible();
  await expect(
    card.getByText(/^Not counted: the liquidity stays yours\. The deposit counts/),
  ).toBeVisible();
  await expect(card.getByRole("img", { name: /^Range .* USDC per WETH; now / })).toBeVisible();
  await expect(
    card.getByText(/^Open a v3 position through the Uniswap v3 position manager \(0x/),
  ).toBeVisible();
  await shot("15-liquidity-card");
  await card.getByRole("button", { name: "Approve" }).click();
  await card.getByLabel("Wallet password").fill(PASSWORD);
  await card.getByRole("button", { name: "Sign and send" }).click();
  await expect(card.getByText("Confirmed", { exact: true })).toBeVisible({ timeout: 90_000 });

  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Portfolio", exact: true })
    .click();
  const listed = page.getByRole("region", { name: "Liquidity positions" }).locator("li.position");
  // The position the earlier test minted, and this one.
  await expect(listed).toHaveCount(2, { timeout: 30_000 });
  await shot("16-two-positions");
});

test("a rebalance from the chat shows the old range, the swap and the new range, and is signed", async ({
  page,
}) => {
  const shot = (name: string) =>
    shots ? page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }) : undefined;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByLabel("Keystore password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "New conversation" }).click();
  await page
    .getByRole("listitem")
    .filter({ hasText: "Claude subscription" })
    .getByRole("button", { name: "Start" })
    .click();
  const composer = page.getByPlaceholder("Message the agent");
  await composer.fill("Rebalance my WETH/USDC position above the price");
  await composer.press("Enter");

  const card = page.locator("main section.approval").first();
  await expect(card.getByText("Awaiting your approval")).toBeVisible({ timeout: 90_000 });
  await expect(card.locator(".approval-title")).toContainText(/^Rebalancev3 #\d+WETH\/USDC 0\.05%/);
  await expect(card.getByText(/^[\d,.]+ to [\d,.]+ USDC per WETH$/)).toBeVisible();
  await expect(
    card.getByText(/with its fees, at least .* The old position is left empty\.$/),
  ).toBeVisible();
  await expect(card.getByText(/^[\d,.]+ USDC for [\d,.]+ WETH, at least [\d,.]+/)).toBeVisible();
  await expect(card.getByRole("img", { name: /^Range .* USDC per WETH; now / })).toBeVisible();
  await expect(card.getByText(/ after the swap is within its 0\.05% fee/)).toBeVisible();
  await expect(
    card.getByText("this account only, which receives the new position NFT"),
  ).toBeVisible();
  // Its removal, its swap through the router and the new position, described step by step.
  await expect(card.getByText(/^Remove liquidity from Uniswap v3 position #\d+/)).toBeVisible();
  await expect(
    card.getByText(/^Open a v3 position through the Uniswap v3 position manager/),
  ).toBeVisible();
  await shot("17-rebalance-card");
  await card.getByRole("button", { name: "Approve" }).click();
  await card.getByLabel("Wallet password").fill(PASSWORD);
  await card.getByRole("button", { name: "Sign and send" }).click();
  await expect(card.getByText("Confirmed", { exact: true })).toBeVisible({ timeout: 120_000 });

  await page
    .getByRole("navigation")
    .getByRole("button", { name: "Portfolio", exact: true })
    .click();
  // The emptied position is no longer listed; the new one is, in range.
  const listed = page.getByRole("region", { name: "Liquidity positions" }).locator("li.position");
  await expect(listed).toHaveCount(2, { timeout: 30_000 });
  await expect(listed.getByText("in range", { exact: true })).toHaveCount(2);
  await shot("18-rebalanced");
});

test("removing an allowed contract saves at once; allowing it again asks for the password", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByLabel("Keystore password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page
    .getByRole("navigation")
    .getByRole("button", { name: /Settings/ })
    .click();
  await page.getByRole("tab", { name: "Policy" }).click();
  const fork = page.getByRole("group", { name: /Ethereum \(local fork\)/ });
  const v4 = fork.getByRole("checkbox", { name: /Uniswap v4 PositionManager/ });
  await expect(v4).toBeChecked();
  await expect(fork.getByRole("checkbox", { name: /Uniswap v3 position manager/ })).toBeChecked();

  await v4.uncheck();
  await page.getByRole("button", { name: "Save policy" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();

  await v4.check();
  await page.getByRole("button", { name: "Save policy" }).click();
  await expect(
    page.getByText("This loosens your policy. Confirm with your password."),
  ).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/17-allowed-contracts.png`, fullPage: true });
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(v4).toBeChecked();
});

test("a position whose manager is not allowed waits, and Always allow adds it and signs", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByLabel("Keystore password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  const policyTab = async () => {
    await page
      .getByRole("navigation")
      .getByRole("button", { name: /Settings/ })
      .click();
    await page.getByRole("tab", { name: "Policy" }).click();
    return page
      .getByRole("group", { name: /Ethereum \(local fork\)/ })
      .getByRole("checkbox", { name: /Uniswap v3 position manager/ });
  };
  const v3 = await policyTab();
  await v3.uncheck();
  await page.getByRole("button", { name: "Save policy" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "New conversation" }).click();
  await page
    .getByRole("listitem")
    .filter({ hasText: "Claude subscription" })
    .getByRole("button", { name: "Start" })
    .click();
  const composer = page.getByPlaceholder("Message the agent");
  await composer.fill("Provide 0.5 WETH and USDC liquidity");
  await composer.press("Enter");

  // Not refused: the manager is only missing from the owner's own list.
  const card = page.locator("main section.approval").first();
  await expect(card.getByText("Awaiting your approval")).toBeVisible({ timeout: 60_000 });
  await expect(
    card.getByText(
      "A step calls a contract that is not in your allowed contracts. Approve it once, or always allow it.",
    ),
  ).toBeVisible();
  const missing = card.locator(".not-in-policy");
  await expect(missing).toContainText("Not in your policy for Ethereum (local fork):");
  await expect(missing.getByRole("listitem")).toHaveCount(1);
  await expect(missing.getByRole("listitem")).toContainText(
    /^Uniswap v3 position manager \(0x.*\) · allowed contracts$/,
  );
  await expect(card.getByRole("button", { name: "Approve once" })).toBeEnabled();
  await card.getByRole("button", { name: "Always allow" }).click();
  await expect(
    card.getByText(/^Adds it to your policy, then approves this action\./),
  ).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/19-always-allow.png`, fullPage: true });
  await card.getByLabel("Wallet password").fill(PASSWORD);
  await card.getByRole("button", { name: "Allow and approve" }).click();
  await expect(card.getByText("Confirmed", { exact: true })).toBeVisible({ timeout: 90_000 });
  // The manager is allowed now, so only the deposit limit is left. The card still says why it
  // waited, but no longer offers to approve what is done.
  await expect(
    card.getByText(
      "Above what Autopilot may deposit into liquidity in a day, so it waits for you.",
      {
        exact: true,
      },
    ),
  ).toBeVisible();
  await expect(card.getByText(/approve it by hand|Approve it once/)).toHaveCount(0);

  await expect(await policyTab()).toBeChecked();
});

test("a model server on this computer is found, added in one click and runs a conversation", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByLabel("Keystore password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();

  await page.getByRole("button", { name: "New conversation" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Add a local model" })).toBeVisible();
  const found = dialog.getByRole("listitem").filter({ hasText: "Stub server" });
  await expect(found).toContainText("stub-model");
  if (shots) await page.screenshot({ path: `${shots}/18-local-model-found.png` });
  await found.getByRole("button", { name: "Add" }).click();

  const conn = dialog.getByRole("listitem").filter({ hasText: "Stub server · OMP" });
  await expect(conn.getByRole("button", { name: "Start" })).toBeEnabled();
  await expect(dialog.getByRole("heading", { name: "Add a local model" })).toBeHidden();
  await expect(dialog.getByRole("button", { name: "Add a local model" })).toBeVisible();
  await expect(conn.getByLabel("Model")).toHaveValue("stub-model");

  // A server on a port the app does not look at is added by its address.
  const other = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ object: "list", data: [{ id: "other-model" }] }));
  });
  await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
  const otherPort = (other.address() as AddressInfo).port;
  try {
    await dialog.getByRole("button", { name: "Add a local model" }).click();
    await dialog.getByLabel("Model server address").fill(`127.0.0.1:${otherPort}`);
    await dialog.getByRole("button", { name: "Add", exact: true }).last().click();
    const added = dialog
      .getByRole("listitem")
      .filter({ hasText: `Model server at 127.0.0.1:${otherPort} · OMP` });
    await expect(added.getByLabel("Model")).toHaveValue("other-model");
  } finally {
    other.close();
  }

  await conn.getByRole("button", { name: "Start" }).click();

  const composer = page.getByPlaceholder("Message the agent");
  await composer.fill("Quote 0.02 ETH to USDC");
  await composer.press("Enter");
  await expect(page.getByText("Got a quote")).toBeVisible({ timeout: 60_000 });

  await page
    .getByRole("navigation")
    .getByRole("button", { name: /Settings/ })
    .click();
  await page.getByRole("tab", { name: "Connections" }).click();
  await expect(
    page.getByRole("heading", { name: "Local and OpenAI-compatible models" }),
  ).toBeVisible();
  // Each is listed once, as a saved endpoint, and not again as a server to add.
  await expect(page.getByRole("button", { name: "Remove Stub server" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: `Remove Model server at 127.0.0.1:${otherPort}` }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Add", exact: true })).toHaveCount(0);
  if (shots)
    await page.screenshot({ path: `${shots}/19-local-model-settings.png`, fullPage: true });
});

test("Codex is signed in from the app with its own sign-in, then can be started", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByLabel("Keystore password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();

  // Settings offers the same button.
  await page
    .getByRole("navigation")
    .getByRole("button", { name: /Settings/ })
    .click();
  await page.getByRole("tab", { name: "Connections" }).click();
  const listed = page.getByRole("listitem").filter({ hasText: "ChatGPT subscription · Codex" });
  await expect(listed).toContainText("Not signed in");
  await expect(listed.getByRole("button", { name: "Sign in to Codex" })).toBeVisible();

  await page.getByRole("button", { name: "New conversation" }).click();
  const dialog = page.getByRole("dialog");
  const codex = dialog.getByRole("listitem").filter({ hasText: "ChatGPT subscription · Codex" });
  await expect(codex.getByRole("button", { name: "Start" })).toBeDisabled();
  // The row is not dimmed as a whole, so its sign-in controls do not look disabled.
  await expect(codex).toHaveCSS("opacity", "1");
  await expect(codex.getByRole("button", { name: "Sign in to Codex" })).toBeEnabled();
  await codex.getByRole("button", { name: "Sign in to Codex" }).click();

  // The link Codex printed opens in the system browser.
  const open = codex.getByRole("link", { name: "Open the Codex sign-in page" });
  await expect(open).toHaveCSS("opacity", "1");
  await expect(open).toHaveAttribute("href", /^https:\/\/auth\.openai\.com\/oauth\/authorize\?/);
  await expect(open).toHaveAttribute("target", "_blank");
  if (shots) await page.screenshot({ path: `${shots}/20-codex-sign-in.png` });

  // A one-time code, for a browser on another device.
  await codex.getByRole("button", { name: "Use a one-time code instead" }).click();
  await expect(codex.getByText("ABCD-12345")).toBeVisible();
  await expect(codex.getByRole("link", { name: "auth.openai.com/codex/device" })).toHaveAttribute(
    "href",
    "https://auth.openai.com/codex/device",
  );
  if (shots) await page.screenshot({ path: `${shots}/21-codex-sign-in-code.png` });

  // The stand-in finishes as if the owner entered the code; the connection opens by itself.
  await expect(codex.getByRole("button", { name: "Start" })).toBeEnabled({ timeout: 15_000 });
  await expect(codex).not.toContainText("Not signed in");
});
