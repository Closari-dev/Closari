// For rehearse.sh only: the RPC of a made-up Base on which nothing has happened, with a block every second.
//
//   bun run infra/shared-host/production/rehearsal-rpc.ts <port>
import { chain } from "@closari/core";
import { fakeRpc } from "../../../packages/service/src/testing.ts";

const rpc = fakeRpc({ port: Number(process.argv[2]) });
rpc.blockTime = 1;
// Whatever the default is: mainnet is Base. The views are those of rehearse.sh, and the keeper asks each for its stock token.
Object.assign(rpc, {
  chainId: chain.BASE.id,
  stocks: Object.fromEntries(
    chain.LAUNCH_STOCKS.map((s, i) => [`0x${(0xd1 + i).toString(16).padStart(40, "0")}`, s.token]),
  ),
});
// As on mainnet at the launch: the factory names a staking address, and no contract stands there yet.
rpc.staking = false;
console.log(`rehearsal RPC on ${rpc.url}`);
