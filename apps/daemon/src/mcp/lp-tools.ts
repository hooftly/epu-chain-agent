import { z } from "zod";
import {
  checkPool,
  prepareAdd,
  prepareOpen,
  prepareRebalance,
  prepareRemove,
} from "../actions/liquidity.ts";
import { submitPrepared } from "../actions/runner.ts";
import { amountArg, chainArg } from "./args.ts";
import { positionsView } from "./positions.ts";
import { defineTool, summary, type Tool } from "./registry.ts";
import { actionView } from "./views.ts";

const getPositions = defineTool({
  name: "get_positions",
  tier: "read",
  description:
    "The account's Uniswap liquidity positions: v3 positions from the position manager, and v4 positions this app minted or the owner saved, plus any v4 position IDs you pass. Each has its pair, fee, price range and current price (base in quote), whether it is in range, its amounts, uncollected fees and USD value.",
  input: z.object({
    chain: chainArg,
    v4Ids: z
      .array(z.string().regex(/^\d+$/, { message: "a v4 position ID is a decimal number" }))
      .max(20)
      .optional()
      .describe("v4 position IDs to read as well. They are not saved."),
  }),
  handler: async ({ app }, { chain, v4Ids }) => {
    const data = await positionsView(app, chain, (v4Ids ?? []).map(BigInt));
    return { text: summary(data), data };
  },
});

const versionArg = z
  .enum(["v3", "v4"])
  .describe(
    "Uniswap version. On v3, ETH is used as WETH. On v4, ETH and WETH pools are different pools.",
  );
const positionArg = z
  .string()
  .regex(/^\d{1,78}$/, { message: "a position ID is a decimal number" })
  .describe("The position's ID, from get_positions");
const LP_NOTE =
  "Liquidity actions pay only this account and do not count toward the spending caps. Autopilot may sign them within the owner's policy, which limits what it deposits in a day; past that, deposits wait for the owner.";

const rangeArg = z.union([
  z
    .object({ min: z.number().positive(), max: z.number().positive() })
    .describe("Prices of tokenA in tokenB"),
  z
    .object({ percent: z.number().positive().lt(100) })
    .describe("A percent either side of the current price"),
  z.literal("full"),
]);
const openInput = z.object({
  tokenA: z.string().min(1).max(64).describe("Token symbol or address"),
  tokenB: z.string().min(1).max(64).describe("Token symbol or address"),
  version: versionArg,
  feePct: z
    .union([z.literal(0.01), z.literal(0.05), z.literal(0.3), z.literal(1)])
    .optional()
    .describe("Fee tier in percent. Defaults to the pool holding the most of both tokens."),
  range: rangeArg,
  amountA: amountArg.optional().describe("Amount of tokenA, in human units"),
  amountB: amountArg.optional().describe("Amount of tokenB, in human units"),
});

const checkPoolTool = defineTool({
  name: "check_pool",
  tier: "read",
  description:
    "Check a Uniswap pool before proposing a deposit, as prepare_open_position would, without preparing anything. Give the pair, version, optional fee tier, the amount you mean to deposit and optionally a range (default 5% either side of the price). Returns the pool's price, the market price quoted both ways for that amount, the band the pool's price must be in (its fee plus the owner's slippage limit) and whether it is, the pool's reserves (v3) and liquidity, the pool's swaps, volume, fees and liquidity providers' share of them in USD over about the last day (`last24h`), and the deposit's range, amounts, USD value, share of the pool and estimated fees a day and APR if the price stays in range (`deposit.fees`). Use it to choose a fee tier, compare what pools would earn, or explain a refusal. For price history, use get_price_history.",
  input: openInput.extend({
    range: rangeArg.optional().describe("Defaults to 5% either side of the current price"),
  }),
  handler: async ({ app }, input) => {
    const data = await checkPool(app, { ...input, range: input.range ?? { percent: 5 } });
    return { text: summary(data), data };
  },
});

const prepareOpenPosition = defineTool({
  name: "prepare_open_position",
  tier: "prepare",
  description: `Propose opening a Uniswap liquidity position in a pool without hooks. The range is given as min and max prices of tokenA in tokenB, as a percent either side of the current price, or "full". Give amountA, amountB or both; the other is worked out from the range. The amounts given go in at the current price. On v4 the maximums allow for the owner's slippage limit, so if the price moves before it lands a deposit may take up to that much more; when the account cannot cover that, nothing more than an amount given is taken. The app picks the pool holding the most of both tokens unless feePct is given, refuses when the pool's price is further from the market (quoted both ways for the deposit's value) than the pool's fee plus the owner's slippage limit (check_pool shows this beforehand), and sets the minimums from that slippage limit. ${LP_NOTE}`,
  input: openInput,
  handler: async ({ app, sessionId }, input) => {
    const action = submitPrepared(app, await prepareOpen(app, input, sessionId), "agent");
    const data = actionView(action, app.profiles.get(action.profileId));
    return { text: summary(data), data };
  },
});

const prepareAddLiquidity = defineTool({
  name: "prepare_add_liquidity",
  tier: "prepare",
  description: `Propose adding to one of the account's liquidity positions. Give an amount of one of its tokens; the other is worked out from the position's range at the current price. Refused when the pool's price is further from the market than the pool's fee plus the owner's slippage limit. On v4, adding also collects the position's fees. ${LP_NOTE}`,
  input: z.object({
    version: versionArg,
    positionId: positionArg,
    token: z.string().min(1).max(64).describe("Which of the position's tokens the amount is in"),
    amount: amountArg.describe("Amount in human units"),
  }),
  handler: async ({ app, sessionId }, input) => {
    const action = submitPrepared(app, await prepareAdd(app, input, sessionId), "agent");
    const data = actionView(action, app.profiles.get(action.profileId));
    return { text: summary(data), data };
  },
});

const prepareRemoveLiquidity = defineTool({
  name: "prepare_remove_liquidity",
  tier: "prepare",
  description: `Propose removing a share of one of the account's liquidity positions and collecting its fees. 100 removes it all, which closes the position; its NFT stays with the account. ${LP_NOTE}`,
  input: z.object({
    version: versionArg,
    positionId: positionArg,
    percent: z.number().positive().max(100).describe("Share of the position to remove, in percent"),
  }),
  handler: async ({ app, sessionId }, input) => {
    const action = submitPrepared(app, await prepareRemove(app, input, sessionId), "agent");
    const data = actionView(action, app.profiles.get(action.profileId));
    return { text: summary(data), data };
  },
});

const prepareCollectFees = defineTool({
  name: "prepare_collect_fees",
  tier: "prepare",
  description: `Propose collecting the uncollected fees of one of the account's liquidity positions, leaving its liquidity in place. ${LP_NOTE}`,
  input: z.object({ version: versionArg, positionId: positionArg }),
  handler: async ({ app, sessionId }, input) => {
    const action = submitPrepared(
      app,
      await prepareRemove(app, { ...input, percent: null }, sessionId),
      "agent",
    );
    const data = actionView(action, app.profiles.get(action.profileId));
    return { text: summary(data), data };
  },
});

const prepareRebalancePosition = defineTool({
  name: "prepare_rebalance_position",
  tier: "prepare",
  description: `Propose moving one of the account's liquidity positions to a new range in the same pool, as one action: the position is emptied, its funds are swapped toward the ratio the new range needs at the current price (through Uniswap v3 pools), and the new range is opened. The range is given as min and max prices of the position's base in its quote (as get_positions shows them), as a percent either side of the current price, or "full". The swap and the new position are sized from what the position pays at the current price; the new position takes at most the amounts shown, and anything left over stays in the account. Refused when the swap would move the price more than 5%, or leave the pool further from the market than its fee plus the owner's slippage limit. The old position is left empty. Nothing rebalances on its own. ${LP_NOTE}`,
  input: z.object({ version: versionArg, positionId: positionArg, range: rangeArg }),
  handler: async ({ app, sessionId }, input) => {
    const action = submitPrepared(app, await prepareRebalance(app, input, sessionId), "agent");
    const data = actionView(action, app.profiles.get(action.profileId));
    return { text: summary(data), data };
  },
});

export const LP_TOOLS: readonly Tool[] = [
  getPositions,
  checkPoolTool,
  prepareOpenPosition,
  prepareAddLiquidity,
  prepareRemoveLiquidity,
  prepareCollectFees,
  prepareRebalancePosition,
];
