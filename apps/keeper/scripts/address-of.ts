// Prints the address of the private key on stdin. For prepare-mainnet.sh, which makes the gas keys on the host: the key itself is
// in no argument and in no output.
import type { Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";

const key = (await Bun.stdin.text()).trim();
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
  console.error("stdin holds no private key");
  process.exit(1);
}
console.log(privateKeyToAddress(key as Hex));
