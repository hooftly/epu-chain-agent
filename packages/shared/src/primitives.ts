import { getAddress, isAddress, isHex } from "viem";
import { z } from "zod";

/** EVM address, accepted in any case and normalized to its checksummed form. */
export const Address = z
  .string()
  .refine((v) => isAddress(v, { strict: false }), { message: "invalid address" })
  .transform((v) => getAddress(v));
export type Address = z.output<typeof Address>;

/** 0x-prefixed hex data. */
/** Whether two addresses are the same, ignoring checksum case. */
export const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export const Hex = z
  .string()
  .refine((v) => isHex(v, { strict: true }), { message: "invalid hex" })
  .transform((v) => v as `0x${string}`);
export type Hex = z.output<typeof Hex>;

/** 32-byte transaction hash. */
export const TxHash = Hex.refine((v) => v.length === 66, { message: "invalid tx hash" });

/**
 * An integer that may arrive as a bigint (in process) or as a decimal string (from JSON).
 * Always parses to bigint.
 */
export const BigIntish = z.union([
  z.bigint(),
  z
    .string()
    .regex(/^-?\d+$/, { message: "expected an integer string" })
    .transform((v) => BigInt(v)),
]);

/** Unsigned variant of {@link BigIntish}. */
export const UintIsh = BigIntish.refine((v) => v >= 0n, {
  message: "expected a non-negative integer",
});

/** Unix time in milliseconds. */
export const TimestampMs = z.number().int().nonnegative();

/** JSON.stringify replacer that writes bigints as decimal strings. */
export function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

/** JSON.stringify with bigints written as decimal strings. */
export function toJson(value: unknown, space?: number): string {
  return JSON.stringify(value, bigintReplacer, space);
}
