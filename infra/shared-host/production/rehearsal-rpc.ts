// For rehearse.sh only: the RPC of a made-up chain 4663 on which nothing has happened, with a block every second.
//
//   bun run infra/shared-host/production/rehearsal-rpc.ts <port>
import { fakeRpc } from "../../../packages/service/src/testing.ts";

const rpc = fakeRpc({ port: Number(process.argv[2]) });
rpc.blockTime = 1;
// As on mainnet at the launch: the factory names a staking address, and no contract stands there yet.
rpc.staking = false;
console.log(`rehearsal RPC on ${rpc.url}`);
