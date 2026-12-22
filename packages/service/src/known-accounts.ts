import type { Address } from "viem";

/**
 * anvil's ten default accounts. Everyone knows their keys, and on the test network they hold the roles, the pool's
 * opening shares and the keeper's and relayer's money, so the public ways in (the test network's gateway, the API's
 * relay) take nothing they signed. The addresses are public; a test derives them from anvil's public test phrase.
 */
export const KNOWN_ACCOUNTS: readonly Address[] = [
  "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
  "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
  "0x976EA74026E726554dB657fA54763abd0C3a0aa9",
  "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955",
  "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f",
  "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720",
];

const HEX = KNOWN_ACCOUNTS.map((a) => a.slice(2).toLowerCase());
const LOWER = new Set(HEX.map((h) => `0x${h}`));

export const isKnown = (address: string): boolean => LOWER.has(address.toLowerCase());

/**
 * Whether call data names one of them. A signed approval (EIP-2612, EIP-3009, Permit2) takes its signer as an
 * argument, so anybody could carry one signed with a known key inside a transaction of their own.
 */
export function namesKnown(data: string): boolean {
  const d = data.toLowerCase();
  return HEX.some((h) => d.includes(h));
}
