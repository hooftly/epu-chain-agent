import type { AbiFunction, AbiParameter } from "viem";
import { getAddress, isAddress, isHex, parseAbiItem, toFunctionSignature } from "viem";

/** Split `name(…)(…)` into its name and its balanced parenthesized groups. */
function splitCastSignature(text: string): { name: string; groups: string[] } | null {
  const m = /^([A-Za-z_$][\w$]*)\s*\(/.exec(text);
  if (!m?.[1]) return null;
  const groups: string[] = [];
  let i = m[0].length - 1;
  while (i < text.length) {
    if (text[i] !== "(") return null;
    let depth = 0;
    let j = i;
    for (; j < text.length; j++) {
      if (text[j] === "(") depth++;
      else if (text[j] === ")" && --depth === 0) break;
    }
    if (depth !== 0) return null;
    groups.push(text.slice(i + 1, j));
    i = j + 1;
    while (text[i] === " ") i++;
  }
  return groups.length >= 1 && groups.length <= 2 ? { name: m[1], groups } : null;
}

/**
 * Parse a function signature in `cast`'s form, `transfer(address,uint256)` or
 * `balanceOf(address)(uint256)` with return types, or in Solidity's form,
 * `function balanceOf(address owner) view returns (uint256)`.
 */
export function parseSignature(signature: string): AbiFunction {
  const text = signature.trim();
  let human: string;
  if (text.startsWith("function ")) human = text;
  else {
    const parts = splitCastSignature(text);
    if (!parts)
      throw new Error(
        `"${signature}" is not a function signature such as "transfer(address,uint256)"`,
      );
    const [params, returns] = parts.groups;
    human = `function ${parts.name}(${params})${returns !== undefined ? ` returns (${returns})` : ""}`;
  }
  let item: ReturnType<typeof parseAbiItem>;
  try {
    item = parseAbiItem(human);
  } catch {
    throw new Error(
      `"${signature}" is not a function signature such as "transfer(address,uint256)"`,
    );
  }
  if (item.type !== "function") throw new Error(`"${signature}" is not a function`);
  return item as AbiFunction;
}

/** The canonical `name(types)` form, as a selector is computed from. */
export function functionText(fn: AbiFunction): string {
  return toFunctionSignature(fn);
}

const INT_RE = /^-?(0x[0-9a-fA-F]+|\d+)$/;

function coerce(param: AbiParameter, value: unknown, path: string): unknown {
  const type = param.type;
  const array = /^(.*)\[(\d*)\]$/.exec(type);
  if (array) {
    const items = typeof value === "string" ? JSON.parse(value) : value;
    if (!Array.isArray(items)) throw new Error(`${path} must be a list for ${type}`);
    if (array[2] && items.length !== Number(array[2]))
      throw new Error(`${path} must have ${array[2]} items for ${type}`);
    const inner = { ...param, type: array[1] as string } as AbiParameter;
    return items.map((v, i) => coerce(inner, v, `${path}[${i}]`));
  }
  if (type === "tuple") {
    const components = (param as { components: readonly AbiParameter[] }).components;
    const items = typeof value === "string" ? JSON.parse(value) : value;
    if (Array.isArray(items)) {
      if (items.length !== components.length)
        throw new Error(`${path} must have ${components.length} fields`);
      return components.map((c, i) => coerce(c, items[i], `${path}.${c.name || i}`));
    }
    if (items && typeof items === "object") {
      return Object.fromEntries(
        components.map((c, i) => [
          c.name ?? String(i),
          coerce(c, (items as Record<string, unknown>)[c.name ?? String(i)], `${path}.${c.name}`),
        ]),
      );
    }
    throw new Error(`${path} must be a list or object for a tuple`);
  }
  if (type.startsWith("uint") || type.startsWith("int")) {
    const text = typeof value === "number" ? String(value) : value;
    if (typeof text !== "string" || !INT_RE.test(text.trim()))
      throw new Error(`${path} must be an integer in base units for ${type}, such as "1000000"`);
    const t = text.trim();
    const n = t.startsWith("-") ? -BigInt(t.slice(1)) : BigInt(t);
    if (type.startsWith("uint") && n < 0n) throw new Error(`${path} must not be negative`);
    return n;
  }
  if (type === "address") {
    if (typeof value !== "string" || !isAddress(value, { strict: false }))
      throw new Error(`${path} must be an address`);
    return getAddress(value);
  }
  if (type === "bool") {
    if (value === true || value === "true") return true;
    if (value === false || value === "false") return false;
    throw new Error(`${path} must be true or false`);
  }
  if (type === "string") return String(value);
  if (type.startsWith("bytes")) {
    if (typeof value !== "string" || !isHex(value, { strict: true }))
      throw new Error(`${path} must be 0x-prefixed hex for ${type}`);
    return value;
  }
  throw new Error(`${path}: unsupported type ${type}`);
}

/**
 * Turn the arguments an agent gives (strings, numbers, booleans and lists, as JSON allows) into
 * the values viem encodes for this function. Integers are base units, as `cast` takes them.
 */
export function coerceArgs(fn: AbiFunction, args: readonly unknown[]): unknown[] {
  if (args.length !== fn.inputs.length) {
    throw new Error(
      `${functionText(fn)} takes ${fn.inputs.length} argument${fn.inputs.length === 1 ? "" : "s"}, got ${args.length}`,
    );
  }
  return fn.inputs.map((p, i) => coerce(p, args[i], p.name || `argument ${i + 1}`));
}

/** A decoded value as display text: integers in base units, lists and tuples as JSON. */
export function displayValue(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "bigint" || typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
}

export function displayArgs(args: readonly unknown[] | undefined): string[] {
  return (args ?? []).map(displayValue);
}
