import { z } from "zod";

// Tool arguments that several tool modules take, defined once so the agent sees one description.

export const chainArg = z
  .string()
  .optional()
  .describe("Chain profile id from list_chains. Defaults to the active chain.");

export const amountArg = z
  .string()
  .regex(/^\d+(\.\d+)?$/, { message: 'use a decimal string such as "0.5"' })
  .describe('Amount in human units as a decimal string, e.g. "0.5"');
