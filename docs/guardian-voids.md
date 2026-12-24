# Guardian voids

The guardian belongs to the Closari team, which has its own money in the pool. It can void a market before its trading ends: every share is then paid at its average price since the listing, and the fees come back. That is meant for an unscheduled exchange closure, but the contract does not check the reason: it stores only a hash of it, in the `GuardianVoided` event of the market factory. Closari publishes every guardian void here with its reason, directly after it was executed and never before: whoever knew of it while trading is open could buy at the pool's expense. The hash on the chain shows that the reason was settled before the void.

**No guardian void so far.**

Each void gets one entry: the date, the market (its stock, its trading day and its address), the exact text of the reason, and the hash.

To check an entry, hash the exact text (UTF-8, without the quotation marks around it), for example with Foundry's `cast keccak "<the exact text>"`: the result must equal `reasonHash` in the `GuardianVoided` event of that market.
