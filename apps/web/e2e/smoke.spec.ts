import { expect, test } from "@playwright/test";

// Must match PASSWORD in the daemon's test helpers.
const PASSWORD = "owner password";
// Set EPU_E2E_SHOTS to a folder to save a screenshot at each step.
const shots = process.env.EPU_E2E_SHOTS;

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
  await page
    .getByRole("listitem")
    .filter({ hasText: "Claude subscription" })
    .getByRole("button", { name: "Start" })
    .click();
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
  await expect(page.getByText("swap ETH → USDC")).toBeVisible();
  // The confirmed swap shows in the portfolio.
  await expect(page.locator("aside .holdings").getByText("USDC")).toBeVisible({ timeout: 15_000 });
  await shot("7-activity");
  await page
    .getByRole("navigation")
    .getByRole("button", { name: /Settings/ })
    .click();
  await page.getByRole("tab", { name: "Policy" }).click();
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
