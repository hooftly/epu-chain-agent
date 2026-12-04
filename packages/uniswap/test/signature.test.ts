import { describe, expect, test } from "bun:test";
import { encodeFunctionData } from "viem";
import { coerceArgs, displayArgs, functionText, parseSignature } from "../src/signature.ts";

describe("parseSignature", () => {
  test("reads cast's form, with or without return types", () => {
    const fn = parseSignature("balanceOf(address)(uint256)");
    expect(functionText(fn)).toBe("balanceOf(address)");
    expect(fn.outputs.map((o) => o.type)).toEqual(["uint256"]);
    expect(parseSignature("transfer(address,uint256)").outputs).toEqual([]);
  });

  test("reads Solidity's form and nested tuples", () => {
    const fn = parseSignature("function f((uint256,address) x, bytes b) view returns (uint256)");
    expect(functionText(fn)).toBe("f((uint256,address),bytes)");
    expect(functionText(parseSignature("g((uint256,(address,bool)),uint8[])(bool)"))).toBe(
      "g((uint256,(address,bool)),uint8[])",
    );
  });

  test("refuses what is not a function signature", () => {
    for (const bad of ["", "transfer", "transfer(address", "event E(uint256)", "f()()()"]) {
      expect(() => parseSignature(bad)).toThrow();
    }
  });
});

describe("coerceArgs", () => {
  test("turns JSON values into encodable ones", () => {
    const fn = parseSignature(
      "f(uint256,int8,address,bool,bytes32,string,uint16[],(uint256,bool))",
    );
    const args = coerceArgs(fn, [
      "1000000",
      -3,
      "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984",
      "true",
      `0x${"ab".repeat(32)}`,
      "hi",
      ["1", 2],
      ["0x10", false],
    ]);
    expect(args).toEqual([
      1_000_000n,
      -3n,
      "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984",
      true,
      `0x${"ab".repeat(32)}`,
      "hi",
      [1n, 2n],
      [16n, false],
    ]);
    expect(() => encodeFunctionData({ abi: [fn], args })).not.toThrow();
    expect(displayArgs([1n, [2n, true]])).toEqual(["1", '["2",true]']);
  });

  test("refuses wrong counts and values with the argument named", () => {
    const fn = parseSignature("function transfer(address to, uint256 amount)");
    expect(() => coerceArgs(fn, ["0x0000000000000000000000000000000000000001"])).toThrow(
      "takes 2 arguments, got 1",
    );
    expect(() => coerceArgs(fn, ["alice", "1"])).toThrow("to must be an address");
    expect(() => coerceArgs(fn, ["0x0000000000000000000000000000000000000001", "1.5"])).toThrow(
      "amount must be an integer",
    );
    expect(() => coerceArgs(parseSignature("f(uint8)"), ["-1"])).toThrow("must not be negative");
  });
});
