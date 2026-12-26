// Does Coinbase's public list still have every stock token that the repository knows, under the same address? Nothing on the
// chain says whose a token is. launch:outside asks the same for a manifest; this needs none, so the nightly run can ask it.
//
//   bun run scripts/checks/coinbase-list.ts     reads only; ends with 1 when a token is missing or has moved
import pinned from "../../contracts/config/assets.8453.json";
import { coinbaseList, listProblem } from "../launch/outside.ts";
import { complain, errorText, say } from "../launch/terminal.ts";

if (import.meta.main) {
  try {
    const tokens = Object.fromEntries(
      Object.entries(pinned.assets).map(([ticker, { token }]) => [ticker, token]),
    );
    const problem = listProblem(tokens, await coinbaseList());
    if (problem) complain(problem);
    else say(`Coinbase's list has ${Object.keys(tokens).join(", ")} at the pinned addresses`);
    process.exitCode = problem ? 1 : 0;
  } catch (e) {
    complain(`Coinbase's list could not be read: ${errorText(e)}`);
    process.exitCode = 1;
  }
}
