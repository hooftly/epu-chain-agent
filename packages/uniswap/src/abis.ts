import { parseAbi, toEventSelector } from "viem";

// The ERC-20, Permit2 and WETH functions the App calls, encodes or decodes, defined once. Each ABI
// holds only the functions its users need: the decoder accepts a call only if it decodes against
// the one ABI for its selector.

export const ERC20_APPROVE_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
]);
export const ERC20_TRANSFER_ABI = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
]);
export const ERC20_ALLOWANCE_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
]);
export const ERC20_BALANCE_ABI = parseAbi(["function balanceOf(address) view returns (uint256)"]);

export const PERMIT2_APPROVE_ABI = parseAbi([
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
]);
export const PERMIT2_ALLOWANCE_ABI = parseAbi([
  "function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
]);

export const WETH_ABI = parseAbi(["function deposit() payable", "function withdraw(uint256 wad)"]);

/** Topic of the ERC-20 `Transfer` event, which ERC-721 shares with the token ID indexed. */
export const TRANSFER_TOPIC = toEventSelector("Transfer(address,address,uint256)");
