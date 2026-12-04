import { z } from "zod";
import { positionsView } from "./positions.ts";
import { defineTool, summary, type Tool } from "./registry.ts";

const chainArg = z
  .string()
  .optional()
  .describe("Chain profile id from list_chains. Defaults to the active chain.");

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

export const LP_TOOLS: readonly Tool[] = [getPositions];
