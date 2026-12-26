# Launch runbook

For a launch on Monday 2026-12-28, with the setup on Sunday 2026-12-27. **The chain is Base (8453), and the coin is USDC.** Until 2026-12-25 the plan was Robinhood Chain; nothing was deployed there, and the tools refuse a manifest or an RPC of it. "The eve" is the day of the setup, the day before the launch day. **If the launch day has to move,** the replay report has to fit the new one: 30 full trading days up to the newest one that is 7 days or more before it. The check names the day on which it has to end. The report to 2026-12-21 fits only Monday. The one to 2026-12-23 fits Wednesday 2026-12-30 and Thursday 2026-12-31, with a sign-off of its own. Any other day needs a new report. For a launch on another day move both, and with them the two dates that follow from it: the full fee and the final delay come 14 days after the launch (`fees.launchPeriod.endDate`, `timelock.finalDelayBy`). `launch:manifest --check` names the right date for each and refuses any other. The site and the README say "two weeks" and name no date, so only the manifest changes. On a Sunday there is no bell: the price feeds rest until 20:00 ET, and the first listing waits for them. For a launch after a trading day, the table has the difference. New York is UTC-5 on these days. The design behind each step is in the [M8 spec](../docs/superpowers/specs/2026-12-21-closari-m8-security-launch-design.md), §8.

**The plan in numbers:** 100 USDC of the team in the pool, deposits of everybody until the pool is worth 10,000 USDC, six stocks, one market a stock ("does it close above the price at the listing?"), 2 USDC a market. A day costs the pool 12 USDC at most, however much money is in it: more deposits change no budget. The amounts below are of this plan. The tools read them from the manifest and the chain, so when the plan grows, their output counts and not this text.

**The six stocks** stand in the manifest and in `contracts/config/assets.8453.json`, and the tools print them. One more, PLTR, is prepared in that file and joins in January with one batch of the owner (step 8, point 4).

All commands are for **Git Bash**, on Windows too. In PowerShell `"$RPC_8453"` is empty.

**A stock has two addresses.** Coinbase's token, such as NVDAc, is what Coinbase's list and the manifest have. Our contracts do not call it directly: each stock has a small contract of ours in front, its *view*, and in our contracts, events and files the view is "the token". Every tool prints both when it matters.

**Five rules**

1. One person reads the steps out, another one does them. Nobody skips a check because the last one passed.
2. No multisig sends a transaction before the deploy is recorded (step 3). The deploy refuses a multisig that was used.
3. **Never send USDC to a contract with "Send".** Money goes in only with the files of step 5. A plain transfer to the pool is visible to everybody and belongs to nobody until it is booked: whoever deposits in between takes a part of it, most of it with a large deposit. What to do if it happened is [below](#usdc-was-sent-with-send). **It comes out only with `launch:batch --withdraw`**, never with a call that somebody types into Safe's app: `withdrawInstant` with all shares leaves everything that open markets pay back later to nobody, for good (up to 70,000 of 300,000 USDC in the audit's test). The tool sends the last shares through the queue.
4. **Use a file once, then delete it.** A deposit that is signed twice pays twice, and an old `resume.json` still works after a later pause. Look at the Safe's history before anybody signs again.
5. A step that fails stops the launch until its row under [When a step fails](#when-a-step-fails) is done. The contracts cannot be changed, and no step has to be finished in a hurry: the launch day can move.

## The days

| When (ET) | When (UTC) | What | Who |
| --- | --- | --- | --- |
| By the evening before the eve | the same | [Everything that has to wait for somebody](#before-the-eve): addresses predicted, CI green on that commit | all |
| Eve, from 10:00 | Eve, from 15:00 | Deploy, checks, setup (steps 1 to 4) | deployer, guardian, owner |
| Eve, after the setup | | Money (step 5) | treasury |
| Eve, after the money | | Services on mainnet, live checks (step 6) | host |
| Eve, by 18:50 | Eve, by 23:50 | Everything that asks for the feeds' age is done: `launch:outside`, `launch:deploy`, `launch:check --live`. AMZN's last round is then nearly 90 hours old, and from 18:57 on they refuse it until it writes again | all |
| Eve, before 20:00 | Before 01:00 | Listing is resumed (step 7). It can be later: nothing is lost before the last moment below | guardian |
| Eve 20:00 | 01:00 | The price feeds write again, each one within about two minutes on 19 of the last 20 Sundays. The keeper lists each stock as soon as its feed has written. **When the eve is a trading day,** it lists right after that day's bell at 16:00 ET instead | nobody |
| **08:30** | **13:30** | **Last moment to list the launch day** | |
| 09:00 | 14:00 | The late fee starts to rise. The pool takes no deposits from here on | |
| 09:30 | 14:30 | Trading ends. The session opens | |
| 16:00 | 21:00 | The bell | |
| 16:05 | 21:05 | The keeper settles the day, then pays and sweeps. Then it lists the next one | nobody |
| 18:00 | 23:00 | A day that is still not settled can be voided by anyone | |
| Evening | | Does the pool need money? The budgets stay (step 8) | treasury |

## Before the eve

**The multisigs and their signers**

1. **Three multisigs**, made in Safe's app on Base (8453): owner, guardian, treasury. **A Safe on another chain is not on Base by itself**, also when the app shows the same address: `bun run launch:outside` says whether the three are there, with the manifest's owners and thresholds, no module and no guard. Version 1.5.0 or 1.4.1. Choose "Pay now", so that they are on the chain. No modules, no guards. The owner and the guardian share no signer. Then leave them alone (rule 2).
2. **Nobody tries their key before the eve, so everybody signs once on that day, before the pool's money goes in.** The guardian and the depositor are fixed for good by the deploy. If too few signers can sign, the deploy is useless, and money that is in the pool already is lost. So the signatures of steps 4 and 5 are spread:

   | File | Multisig | Who signs |
   | --- | --- | --- |
   | `--guardian-start` | guardian | its signers 2 and 3 |
   | `--setup` | owner | its signers 2 and 3 |
   | `--test-deposit` (10 USDC), then `--test-withdrawal` | treasury | two for the one, two for the other, so that all three have signed once |

   The numbers are the order in the manifest. Signer 1 of the owner and signer 1 of the guardian are signers of the treasury too, and prove their key there. Is that different in your manifest: spread the signatures so that every name has signed once. **Somebody cannot sign: stop before `--fund`.** Only 10 USDC are at risk then. The way out is a new deploy with new deployers and new multisigs.

   *An option, not a part of the plan:* a practice Safe with the same owners and the same threshold shows the same before the deploy. `LAUNCH_MANIFEST=<path> RPC_8453=<url> bun run launch:batch --try --safe <throwaway address>` says whether the deploy would accept a Safe made this way, and writes a file with two calls that change nothing. Its signers read it with `RPC_8453=<url> bun run launch:read <file> --nonce <n> --no-manifest`.

   **The first real signature is also the first look at the hashes** in the real app and on the real devices: the pause. Take the time for it. If a hash differs although nobody did anything wrong, the app makes the transaction in another way than our tool thinks: nobody signs, and the team looks into it. Nothing is lost at that point.
3. Every signer can run `bun run launch:read <file> --nonce <n>` in a checkout of this repository. It says in words what a file does, and it refuses a file that is for none of the three multisigs or that names itself anything but what our tool writes. It needs the newest commit: the record of the deploy in it names the multisigs.

**Accounts and money**

4. **Three fresh accounts** on a hardware wallet that never sent a transaction: the deployer, a spare deployer, the staking deployer. Each is used once at most and then retired. The staking deployer needs nothing until $CLSR exists; if its key is lost, these contracts can never have staking.
5. **Try the hardware wallet** with another account of the same device: turn on the setting for contract data ("blind signing") in its Ethereum app, and send 0 ETH to yourself on Base with `cast send <own address> 0x00 --chain 8453 --rpc-url "$RPC_8453" --ledger --hd-path "<path>"`. A fresh account on a used device always needs its `--hd-path`.
6. **ETH on Base:** gas costs little there: 0.006 gwei on 2026-12-26. Posting a transaction's data to Ethereum is extra, and was under 1% of the deploy's cost. Measured in the rehearsal of that day with six stocks:

   | What | Transactions | Gas | ETH at that price |
   | --- | --- | --- | --- |
   | Deploy and six views | 18 | 26.3 million | 0.00016 |
   | The keeper's day, from the listing to the last payment, and the listing of the next day | 41 | 16.1 million | 0.0001 |
   | One relayed trade | 1 | 0.28 million | 0.0000017 |

   The largest single transaction is a part of the deploy with 4.7 million gas. The owner's setup used 3.1 million, of the 16.8 million that one may use on Base.

   The price can rise many times over within a day, so the accounts get much more than that:

   | Account | ETH |
   | --- | --- |
   | Deployer | 0.002, about 12 times the cost. `launch:deploy` asks for twice what it expects to use, and says how much is missing |
   | Spare deployer | Nothing. It gets the same only when it is needed |
   | Whoever executes for a multisig, one signer of each | 0.0005 |
   | Keeper | 0.003, for 30 trading days or more at that price. Look at it every week: the alert `balance` comes only when it is nearly empty |
   | Relayer | 0.001, about 580 trades at that price |
7. **USDC on 8453:** 105.01 in all: 100 for the pool, 5 for the bounty fund (20 days of six stocks), and a cent for rounding. Only 20 USDC go to the treasury now. The other 85.01 follow after the test on the eve.

**The commit**

8. **The manifest**, outside the repository, with every value and sign-off filled in. `bun run launch:manifest --check <path>` finds nothing but what is needed later. **No spare keeper, or no backup outside the host, on the first day?** Then say so: `service.hotSpare` and `service.keeper.spareFundingWei` are `null`, or `service.backupTarget` is, and somebody accepts it by name and date in `signoffs.reducedOperations`, with `"spareKeeper": "launch without a spare keeper"` or `"backup": "launch without an off-host backup"`. The checks then show a notice.
9. On the computer that deploys: a clean checkout, `bun install --frozen-lockfile`, `LAUNCH_MANIFEST` set to the manifest's path, and an archive RPC in the variable that the manifest names. The checks read old blocks. **Use a provider with a key of your own for the days of the launch.** The public nodes of Base are limited: on 2026-12-26 `mainnet.base.org` answered half of a batch of 50 questions, and `base-rpc.publicnode.com` had an error for a transaction that was not mined yet, at which the signing tool stops. `launch:deploy` and `launch:views` test for that and refuse such a node before anything is sent. Every command keeps to 18 requests a second by itself, forge and cast included, and asks again for what a node refused for the rate; `RPC_PACE=<requests a second>` changes that for a node that allows more, and makes everything quicker.
10. **The evening before the eve, on the server: the rehearsal with the real manifest.** It has to start before 10:00 ET on the eve: after that it says that the eve is over. After the three real multisigs exist, and before the next point: `RPC_8453=<url> bun run launch:dry-run --manifest <path>`, with `--limit 25` when the launch will go through Base's public node. It goes through this whole runbook on a copy of the chain and sends nothing to the chain itself. It takes the real deployer, multisigs, owners and thresholds, so it is the best check of them that there is. Then read `contracts/launch-rehearsal/rehearsal.log`: it shows every command with what you will see on the eve.

    *Good:* its last lines are "the whole launch went through on a copy of the live chain". Anything else is cleared up before the addresses are committed.
11. **Predict, commit, push, and wait for CI:** `bun run launch:predict --spare <spare deployer>` writes `contracts/deployments/8453.predicted.json` with the addresses of both deployers. Commit it. It also prints the manifest's sha256. **Write it down:** `launch:manifest --check`, `launch:check`, the rehearsal and the deploy's summary print it too, and it has to be the same everywhere. Another one is another file: stop, and find out what differs. Has the spare deployer to be used, only the deployer's address in the file changes, and the sha256 with it. The deploy takes only a commit on which CI is green, and a full CI run takes about half an hour. Nothing may be committed after that until the deploy is done.
12. **What the contracts build on:** `bun run launch:outside`. It asks Base for USDC, Permit2, Coinbase's registry, the factory of the stock tokens, each token, each price feed and the three multisigs, and compares the tokens with Coinbase's public list. *Good:* "everything outside is as it was reviewed". Over a weekend or a holiday it can refuse a calm stock's price as too old; it then says when to try again. `launch:deploy` runs it again before it sends anything, and right before the phrase it runs the whole launch with the manifest's values on the real chain, in one request that sends nothing: the deploy, the views, the setup, a listed and a settled day.

    **Compare the token addresses by eye as well,** each signer on their own: the manifest's against `https://api.coinbase.com/v1/tokenized-stocks` or Coinbase's own pages. Nothing on the chain says whose a token is, and anybody can make one with the same name, symbol and code.
13. `bun run launch:check --offline` ends with "nothing speaks against going on": the manifest, the signed replay, the licence, the prediction and CI. `bun run launch:deploy` without `--broadcast` passes as well: it runs every check against the chain and sends nothing.
14. **The host** is prepared (infra/README.md, "Mainnet on the shared host", steps 1 to 6), webhooks tried, one backup made.

## 1. Rehearse

Delete everything in `contracts/launch/`. Then `bun run launch:deploy`.

*Good:* the addresses are the ones that everybody has on paper, and the summary at its end names the right owner, guardian, treasury and depositor, and the manifest's sha256 is the one that `launch:predict` printed. **A wrong depositor can never be corrected.**

## 2. Deploy

`bun run launch:deploy --broadcast --ledger --hd-path "<path>"`. Compare the summary once more, type the phrase, confirm 12 transactions on the device.

*Good:* "the record is written". *Undo:* none. A deploy with a wrong value is left unused, and a new one is made with new accounts.

## 3. Check what is there

`bun run launch:code`. Commit `contracts/deployments/8453.json` and push it, so that every signer has it.

Then tag the commit that was deployed. It is the one in the record, not the one that added the record:

    git tag -a v1.0.0 "$(bun -e 'console.log(require("./contracts/deployments/8453.json").commit)')" -m "Closari 1.0.0, deployed on Base (8453)"
    git push origin v1.0.0

On GitHub under "Releases" make a release from the tag with the text of `CHANGELOG.md`. **Attach the replay's two datasets to it,** `2026-12-23-base-launch-30` (the signed report) and `2026-12-23-base-launch` (the longer window): they are not in git, and without them nobody can repeat the report. How to pack them, compare them with the report's hash and try them in a fresh clone stands under "Publishing a dataset" in [apps/replay/README.md](../apps/replay/README.md). Nothing waits for it, but it is done on the launch day.

*Good:* it passes. From here on the multisigs may be used. `launch:post-deploy` comes after the views, right below, and is for this moment only: it also asks that nobody but the treasury can deposit, which changes in step 6. Later the check is `launch:post-config`.

**At any time from now on**, while the multisigs sign: `bun run launch:verify --send` publishes the sources of the contracts, so that everybody can read them. It runs only in a clean checkout whose `contracts/` is that of the deploy's commit, because the code does not show a comment. Before it sends anything it compiles each request on its own and compares the result with the deployed code. When Sourcify already has sources for one of our addresses, it compares them with ours and names every difference. The sources go to Sourcify, which serves Base and needs no key. It passes a match on to Blockscout, Routescan and Etherscan by itself, to Etherscan only within a daily quota, so **nobody can count on Basescan showing them**. To send them to Basescan directly as well, a free key from etherscan.io is needed: put `"explorerUrl": "https://api.etherscan.io/v2/api?chainid=8453"` and `"explorerApiKeyEnv": "ETHERSCAN_API_KEY"` into the manifest's `chain.verification` before the deploy, and set that variable to the key. It never goes into a file of this repository. Without a key anybody can still do it by hand on basescan.org, "Verify and Publish". Markets need nothing: they are minimal proxies, and an explorer leads from them to `LMSRMarket`.

*Good:* "the sources are published". *If it fails:* **nothing waits for it.** Go on with step 4 and run the same command again later. It says which contract is open and why, and leaves out what Sourcify has already.

**Now the views of the stocks**, before the setup. `bun run launch:views` shows that six are missing. Then, from the same deployer:

`bun run launch:views --broadcast --ledger --hd-path "<path>"`. Type the phrase and confirm one transaction for each stock. Then `bun run launch:code` once more, which now has the views too, and `bun run launch:post-deploy`. **"STOP" or a check that was skipped: nobody signs the setup.** Only staking may be left out, and it says so. The setup batch makes the same check itself and writes no file without it.

*Good:* "every stock has its view", and each line names the view and Coinbase's token behind it. Compare the token once more with Coinbase's list, by eye; every check compares it too. **Never go by what a view says of itself**, on an explorer or elsewhere: only the hub's answer counts (`viewOf`), and it has to be the address that was predicted. *If the connection breaks:* run the same command again, it makes only what is missing. The setup batch refuses while a view is missing or is another one than the record has. After this the deployer is retired.

**Then the texts and the site's list:** `bun run launch:docs`. It writes the addresses into the README and the views into `packages/core/src/chain.ts`. Commit both and push. The site and the services are built from that commit in step 6: a build without the views cannot tell which stock a market is on.

## 4. Set up, at once

Until this step is done the timelock has no delay, and anyone may list a day. So do both parts one after the other.

Each part is the same movement:

- the command tries the calls on a copy of the chain, writes a file and prints what it does;
- one signer opens the file in the multisig's Safe, under "Transaction Builder". The app then has a transaction with a nonce;
- **every signer** runs `bun run launch:read <file> --nonce <the nonce in the app>` on their own computer, with an RPC in `RPC_8453` (`https://mainnet.base.org` is enough). For a file that names stocks it shows a line for each: Coinbase's token, our view, and "made by our hub: yes". It asks the hub on the chain, because a forged view can have the same code and name the right token. **"NO" or "NOT CHECKED": nobody signs.** For the trading hours it says "all as this checkout's calendar has them". If one day differs it names it and ends with an error, because the calls hash alone comes from the computer that made the file. One exception: a correction that closes days ends without an error and says "NOT AS THIS CHECKOUT'S CALENDAR HAS THEM". Sign it only when its maker has read out every closed day and each one is an announced closure. For a void it names the stock and the day of each market. Its lines, the printed ones and the app show the same calls, and the Safe's address is the one of the app. When it ends with an error, nobody signs;
- **the calls hash is compared by voice.** The command prints it, five groups of four, and `launch:read` works it out again from the file. Whoever made the file reads it to the signers on a call, or sends it another way than the file: somebody who can change the file on its way can change a message beside it too. One different digit: nobody signs;
- **every signer compares what is queued, before signing.** The file is not what they sign: whoever put it into the app could have queued other calls. In the app: open the transaction, tab "Hashes" (part of its details); the nonce and the **safeTxHash** are the ones of `launch:read`, character by character. On the hardware wallet: the **domain hash** and the **message hash** are the ones of `launch:read`. One difference: nobody signs, and the transaction is rejected in the app;
- they sign. **Whoever executes compares the safeTxHash once more**, right before.

1. `bun run launch:batch --guardian-start`, signed by the **guardian**, signers 2 and 3: no day is listed yet, and every known dividend and split day ahead is left out from the start. It names each day with its source, and what is still open. `launch:read` shows "made by our hub: yes" for every stock in it. The setup is refused until this is executed.
2. `bun run launch:batch --setup`, signed by the **owner**, signers 2 and 3: two calls, `propose` and `execute`, in one transaction. They must stay in one transaction.
3. `bun run launch:post-config`, and commit `contracts/deployments/8453-proposals.json`. This file has the ids of our own proposals. The check needs it to tell them from foreign ones.

*Good:* the last line is "everything is as the manifest says, and no proposal is pending", and `echo $?` right after the command says 0. In every other case it says 1, and the last lines say what is wrong. A pending proposal always comes last, with the command that cancels it. *Undo:* `--correct canary` (below), one hour each. No money is in yet.

## 5. Put the money in

All signed by the **treasury** (or by the manifest's depositor). In this order; the tool refuses another one.

1. `bun run launch:batch --test-deposit`: 10 of the 100 USDC go in, signed by two of the three. Look at the treasury's pool shares: 9.999.
2. `bun run launch:batch --test-withdrawal`: about half comes back, 4.99 USDC. The third signer is one of the two who sign it. The way out works.

   **Stop here and count:** has every signer of all three multisigs signed once today? Only then go on.
3. **Only now** the rest of the USDC goes from your wallet to the treasury multisig, with an ordinary "Send". The multisig is not a contract of ours: here "Send" is right.
4. `bun run launch:batch --fund`: the rest of the opening amount.
5. `bun run launch:batch --bounties`: 5 USDC for whoever lists and settles. A day of six stocks pays 0.24, so it lasts 20 trading days. `launch:pool` names the day on which it runs out, and says "FILL IT UP" when fewer than five days are left: the same command then fills it up to the manifest's amount again. When it is empty the contracts and the keeper go on, but nobody else has a reason to list or to settle. This money cannot be taken out again, but what our own keeper earns arrives in the keeper's account.
6. `bun run launch:post-config` again. It says that deposits are closed: nobody but the treasury can deposit yet.

*Good:* the pool is worth 100 USDC, "nothing to do: the pool holds 100 USDC, and 72 USDC are enough". *Undo:* `--withdraw <shares>`, and `bun run launch:pool` afterwards, which says whether the next day can still be listed. Everything: see Emergency.

## 6. Services and pages

The host's steps 7 to 10 in infra/README.md: factory address and start block, `switch-to-mainnet.sh --dry-run`, the switch, and the look from another computer.

*Good:* `/api/v1/status` starts with `"health":"ok"`. The pages say that trading ends when the session opens, what a depositor can lose, and that there was no external review. *Undo:* `switch-to-devnet.sh`.

**Now open deposits for everybody.** Only after the switch, and only with the legal yes. In this order:

1. Look at the pool page on mainnet, on a phone too: the risks stand above the form, and the box has to be ticked. A visitor from a blocked country cannot deposit there. The contract itself knows neither risks nor countries.
2. **Choose when the 48 hours begin.** Until then every change by the owner waits 1 hour.

   | | With the opening | Later |
   | --- | --- | --- |
   | Command | `bun run launch:batch --deposit-cap 10000 --with-final-delay` | `bun run launch:batch --deposit-cap 10000` |
   | What is signed | One proposal with both: the cap, then the delay. Both take effect together, or neither does | One proposal with the cap. The delay follows with `--final-delay` (step 8, point 5), by the manifest's `finalDelayBy` at the latest |
   | For depositors | They always have 48 hours to leave before a change by the owner | At first they have 1 hour |
   | A correction afterwards: a bounty, a fee, a limit, a price feed, the calendar, the cap | 48 hours. Days that can be listed within 60 hours need a skip or a pause first | 1 hour, until `--final-delay` |
   | Opening again after `--close-deposits` | 48 hours | 1 hour |
   | At once in both cases | Guardian: pause, skip, void, close deposits, cancel. Treasury: top-up, withdrawal | The same |

   **Settle every correction before signing, afterwards it takes 48 hours.** So `bun run launch:post-config` first, and its last line has to say that everything is as the manifest says. Going back to 1 hour takes 48 hours too. What has to change on a fixed day, such as the fee at the end of the launch period, is proposed two days ahead.

   The **owner** signs, best signer 1 and one of the others. The command asks the API whether it has the risks in this commit's words, and asks you to type the site's name.
3. One hour later, in both cases, the `cast send` line that it printed, by anybody. As long as the proposal waits, `--resume` is refused.
4. `bun run launch:post-config`. It takes both delays, and the line "delay" says which one is in force: 48 h or 1 h. `launch:check` and `--resume` say it too.

*Good:* "deposits        are open for everybody up to 10,000 USDC in all", and no proposal is pending. *Undo:* `bun run launch:batch --close-deposits`, signed by the **guardian**, at once. It cancels the proposal too, if it still waits.

**No legal yes, or it is after 18:30 ET?** Leave it out and go on with step 7: nothing waits for it, and the markets do not need it. The pool opens on another day with the same four points. Does the manifest say `"depositCap": "0"`: then the pool is meant to stay closed, and the cap goes into the manifest first.

## 7. Open

`bun run launch:check --live`, with the second provider's URL in `RPC_8453_SECOND`. It checks what the contracts build on, the contracts, the views, the settings, the money, the site, the API, the MCP server and both RPCs, runs this build's contracts once against the real chain without a transaction (this needs `forge build` before it), and then asks four or five questions that only a person can answer. Type "yes" only for what you have seen. What it cannot read counts as open.

*Good:* "nothing speaks against going on". Otherwise it names each open point and who supplies it, and listing stays paused.

`bun run launch:batch --resume`, signed by the **guardian**. It is written only while every value is the manifest's and no proposal is pending, the one that opens deposits included.

Until 20:00 ET on Sunday nothing happens: a listing is refused (`ReferenceStale`), because the factory takes no price that is older than 24 hours and 15 minutes. Then the feeds write and the keeper lists the six markets. After a trading day the refusal is `TooEarly`, until the bell at 16:00 ET. If one feed is late, the keeper lists the other stocks and tries this one again. It can be listed until 8:30 ET.

*Good, 15 minutes after that:* every stock has one market, the pool has reserved 12 USDC, no alert is open. *Undo:* `bun run launch:batch --pause` stops new days. Open markets go on, settle and pay.

**The last thing on the evening on which deposits open: keep the closing ready.** With a file made in advance the guardian can close the pool in a minute instead of ten.

1. After `--resume`: `bun run launch:batch --close-deposits`. The file opens in the guardian's Safe as always, and every signer compares it.
2. **One** signer signs it, and nobody executes it. In the emergency any other signer signs and executes it in one go. *Not with all signatures:* they are public in Safe's service, and with all of them anybody at all could send the transaction and close the pool.
3. **It holds the guardian's next nonce.** A Safe executes its transactions in the order of their nonces, so everything that comes later would wait behind it: a `--pause`, a `--void`, a `--skip`. So for every other file of the guardian, **set the nonce in the app back to the Safe's next one**, which `launch:batch` prints as `nonce`. `launch:read` warns when the app shows a later one. The app then shows two transactions with the same nonce. The one that is executed counts, and the other one is void.
4. After every other transaction of the guardian the prepared one is used up. Prepare a new one at the end.

It does not help against a transfer that went to the pool by mistake: programs see that at once, and in the review's test 963 of 1,000 USDC were lost that way. Only rule 3 helps there.

## 8. Every evening

1. After 16:05 ET: every stock has a result, with the round and its time, and every market is swept. **Only then is the next day listed.** The keeper keeps this order, and whoever does it by hand has to as well: settle, distribute, pay, sweep, process the queue, list. Two days of 12 USDC at once would need a pool of 120 USDC, so with 100 a part of the stocks would have no market.
2. **Does the pool need money?** `bun run launch:pool`. Its last line says "nothing to do", or how much to top up and with which command. It goes by **what the pool holds**: its free cash and the budgets in open markets together. This figure stands still from the last sweep of one evening to the next one, so the answer is the same at any time in between. The free cash alone falls when a day is listed, without any loss. What waits in the queue for withdrawals is taken off.

   **Not all of it is the team's.** The line "whose money" says how much belongs to others. They can take it out at any time, so the tool warns when the team's part alone would be under the mark: have that much ready. More money in the pool is no reason for larger budgets: they stay at 2 USDC a market (point 3).

   | The pool holds | What the tool says |
   | --- | --- |
   | 72 USDC or more | Nothing to do |
   | Less than 72 | Top up to 100. After one more bad day not every stock could be listed |
   | Less than 60, and no day is listed | Not every stock can be listed: all markets together may take 20% of the pool |
   | Less than 40, and no day is listed | No day can be listed at 2 USDC a market: one market may take 5% of the pool |
   | Listing is paused | No amount: the team wants its money out, or needs none now |
   | A traded day waits for its sweeps, from 9:00 ET on | Look again after tonight's last sweep. What the day costs is not known before that. If it could close the markets, the tool says so: have the money ready |

   **Make, sign and execute a top-up in one go, between the evening's last sweep and the first trade.** A file older than that evening is made anew, also when some have signed it. Trades push the price that a deposit pays, and somebody can do that on purpose. So the file asks for at least 99.9% of the shares of that moment, and `launch:batch` writes none while the prices for a deposit and for a withdrawal are more than 1% apart. In a pool of 100 USDC a trade of about 1 USDC is enough for that. From 9:00 ET until the last sweep the pool takes no deposit at all.
3. **Larger budgets: not while this pool is open to others.** They stay at 2 USDC a market. The larger the budgets, the more a depositor can lose to somebody who pushes the price just before the deposit, and this contract has no limit against it. Larger budgets together with deposits of everybody need a new contract with a limit on deposits at pushed prices, so a new deployment. The tool says so at `--budgets` too. What follows is only for a pool that is closed to others and stays closed.

   Not before a clean day: every stock settled from a round, no void other than `TIE_ZONE` or `CORP_ACTION`, no alert above warn. The launch plan has the same budgets for the launch day and for later, so `--budgets launch` says "nothing changes" until the manifest is changed: `budgetAbove` and `budgetRange` of each stock, and `pool.openingAmount`. `bun run launch:manifest --check <path>` then says what pool they need: 360 USDC for 10 a market with one market for each of six stocks. Top up first. The guardian pauses before the bell, or the keeper lists the next day with the old budgets. Then `bun run launch:batch --budgets launch`, signed by the **owner**. One hour later anybody with a little ETH sends the second step with the `cast send` line that the tool printed, with their own `--hd-path`; `bun run launch:post-config --budgets launch`; the guardian resumes before 8:30 ET. The way back is `--budgets canary`.
4. **More stocks.** The pool needs the larger of budget / 5% and day / 20% (`pool.limits`), plus what the day before can have cost. Seven stocks need 84 USDC at 2 a market, eight need 96. With less, somebody can keep the last stock from being listed with small trades.

   **To add one**, such as PLTR in January. On the chain it is one new view and one batch of the owner. Before that come a small commit and a new build of the site and the services, so plan a day for it:

   1. **The commit.** A replay of 30 full trading days on Base with the stock in it: for PLTR that is 2027-01-20 at the earliest. Its token, feed, strike step and volatility in `contracts/config/assets.8453.json`: PLTR's are there already, only its name in `tickers` is missing. In `packages/core`: the stock in `LAUNCH_STOCKS` (`src/chain.ts`), how far its ex-days and splits were looked up, with the source, in `STEP_CHECKS` (`src/calendar/steps.ts`), and its days to leave out or the open question in `src/calendar/left-out.ts`. Without the entry in `STEP_CHECKS`, `launch:check` refuses the stock. Push, wait for CI.
   2. **The manifest.** The stock in `assets`, with the same budget as the others. `bun run launch:manifest --check <path>` and `bun run launch:outside`. Top up if `launch:pool` asks for it afterwards.
   3. **The view.** `bun run launch:views --from <address> --broadcast --ledger --hd-path "<path>"`, from any account with a little ETH. It makes only the new view and writes it into `contracts/deployments/8453.json`: commit that, `bun run launch:docs`, commit, and every signer pulls.
   4. **Build and deploy the site and the services** from that commit, with the stock in the keeper's `TOKENS`. Before that nobody could see its markets.
   5. `bun run launch:batch --correct canary`, signed by the **owner**. It has to list one setting, the new stock, and the line "stock" with "made by our hub: yes". Then the delay in force, the second step, `launch:post-config`. The keeper lists it with the next day.

   **All stocks of a day are listed together, right after the sweep.** The keeper does that by itself. Whoever lists by hand lists all of them in one go. If one is listed and traded and another one follows much later, for example after a weekend, one waiting withdrawal of 10 USDC can block the late one until the next sweep. Nothing is lost then: the stock has no market that day.
5. **The final delay**, if it did not come with the opening of the pool (step 6): when the launch is stable and by the manifest's `finalDelayBy` at the latest. Settle every correction before signing, afterwards it takes 48 hours. `bun run launch:batch --final-delay`, one hour, the second step, `bun run launch:post-config --delay final` (with `--budgets launch` if they were raised). Then the texts say 48 hours.
6. **The full fee.** The site and the README say that the base fee rises from 0.25% to 0.50% two weeks after the first trading day. **Nothing on the chain does that by itself.** `launch:post-config` and `launch:check --live` name it from a week before, and call it OVERDUE afterwards. The final delay has its notice in the same place.

   | First trading day | The owner signs, with the 48-hour delay | Anybody executes, from | Latest day for the final delay |
   | --- | --- | --- | --- |
   | 2026-12-28 | on 2027-01-09, a Saturday. Signed later, it comes that much later | 2027-01-11 | 2027-01-11 |
   | 2026-12-30 | on 2027-01-11 | 2027-01-13 | 2027-01-13 |
   | 2026-12-31 | on 2027-01-12 | 2027-01-14 | 2027-01-14 |

   `bun run launch:batch --full-fee`, signed by the **owner**. It writes no file while the proposal could be executed before the day that was announced: with 48 hours the earliest moment is midnight in New York two days before, with one hour it is an hour before the day. Then the second step and `launch:post-config`, which from then on expects the full fee. It holds for the markets that are listed after it: those of the next trading day.

**After every transaction of a multisig, and after every second step:** `bun run launch:post-config`, with `--budgets launch` if they were raised. It says which delay is in force; with `--delay final` it takes only the 48 hours. Between a proposal and its second step it names that one proposal as pending and nothing else. After every proposal also commit `contracts/deployments/8453-proposals.json`. A proposal never expires, and anybody can execute one that is ready: this check is what finds one that was forgotten.

## Days to leave out

Whoever knows before 9:30 ET that a day will be void can trade on it.

- **A void for a tie, a dividend or a split** pays every share the market's opening price and gives the fees back. No trade can move that price, so the pool keeps its budget. But somebody who foresees the void can still buy the side that has fallen since the opening, and gains at the expense of the traders who bought it before (214 USDC in the audit's test).
- **Every other void** (by the guardian, for a paused oracle, or because no usable price came) pays an average, which can be pushed. It costs the pool almost the whole day's budget (98% in the review's test), and other traders pay as well.

So the guardian leaves such a day out: `bun run launch:batch --skip <ticker|all> <day>`, or for every known one at once `bun run launch:batch --skip-next`.

- **The day on which a dividend is paid.** Coinbase's token takes a dividend in on its **payment day**, not on the ex-day: NVDAc's multiplier rose on 2026-10-01 at 12:47 ET and on 2026-12-23 at 14:10 ET, both payment days, at once, without notice on the chain and without a pause. The day then voids. Leave the whole day out. Do not open it again: nobody knows the hour.
- **The day of a split and the session before it.** Before its only split so far Coinbase paused the price 11 minutes before the bell of the eve, until after the open of the next day.
- An announced closure, or an early close: `all`.
- **A price feed that has died:** every day of that stock, `--skip NVDA 2027-03-10..2027-03-31`. The stock cannot be taken off the list, because the contract asks the feed for a price even then. The range goes to the last day of the calendar on the chain; when the calendar gets another quarter, skip that one first.

The known days stand in `packages/core/src/calendar/left-out.ts`, each with its source and the day on which somebody read it. The keeper does not list them. That is not enough, because **anybody can list a day**: only the guardian's skip stops it on the chain.

**Every week, on the first trading day, look the dates up.** Ten minutes, for every stock:

1. Each company's own investor page, for a **dividend** (the payment date, not the ex-date) and for a **split** (the first day at the new price). `packages/core/src/calendar/steps.ts` names the page of each. A company that pays every quarter names the next date with its results. One that has never paid may start: look all the same, and for a split as well.
2. Something new? Enter it in `left-out.ts` with its source and today's date, for a split two entries: the session before and the first session at the new price. Commit it, and deploy the keeper.
3. `bun run launch:batch --skip-next`, signed by the **guardian**. It takes every known day ahead that is not left out on the chain yet, names each one with its source, and says what is still open. It writes nothing when there is nothing to sign, and it refuses a day that is listed already or has begun.
4. `bun run launch:pool`: how long does the bounty fund last?
5. Enter how far you have looked, as `checkedUntil` with its source, in `packages/core/src/calendar/steps.ts`. The monitor warns before a date runs out. The first one is INTC's, on 2027-01-20.
6. Nothing new? Write into the team's channel who looked and when. `bun run launch:check` names the next known day of each stock, or says OPEN. **OPEN means that nobody knows, not that there is none.**

Before another stock is added, look up its days first.

**A change that nobody announced.** The alert says that a token's multiplier has changed. If it comes before 9:30 ET, trading in that stock's markets stops by itself, and the day voids at the opening prices. To see it yourself: `cast call <Coinbase's token> "uiMultiplier()(uint256)" --rpc-url "$RPC_8453"`.

**If the day was listed all the same, no guardian void after the step.** From the step on nobody can trade, and the day voids by itself at the opening prices, which nobody can push. A guardian void pays the average since the listing instead, with every hour in which somebody has pushed the price.

**A skip has to be executed before 16:00 ET on the trading day before** (13:00 ET if that one closes early). Right after the bell the keeper lists the next day, and for a day that is listed the tool refuses the skip: it would change nothing. The keeper holds back a day that stands in `left-out.ts`, so there a late skip still works as long as nobody else has listed the day. If the time is too close, `--pause` first. `bun run launch:pool` shows the days that are left out.

`--unskip <ticker|all> <day>` opens the day again. It was left out for a reason: make sure that the reason is gone.

## Emergency

**The ten minutes after something goes wrong.** Whoever sees it writes at once in the team's channel: what, since when, who has it. From then on one person decides and one types.

| Minute | Who | What |
| --- | --- | --- |
| 0 to 2 | whoever has it | If new days may be wrong: make the `--pause` file and send it to the guardian's signers. A pause that was not needed costs nothing: open markets go on, settle and pay |
| 2 to 5 | two signers of the guardian | `launch:read` with the nonce, compare the hashes in the app and on the device, sign, execute. An unknown proposal comes before everything else: `--cancel <id>` |
| 2 to 5 | whoever has it | `bun run launch:post-config` and `/api/v1/status`: is it the contracts, the money, or only the services? |
| 5 to 10 | the host | Only the services: infra/README.md, "Alerts", has a line for each code. The contracts go on without the host, but somebody has to settle within two hours of the bell |
| 5 to 10 | whoever decides | One plain sentence to the traders on the site or on X, but not while an open market may still have to be voided (see "A void"): what does not work, that open markets are paid by the contract, and when the next word comes. No cause before it is known |

**The guardian's files and the nonce:** a prepared `--close-deposits` may wait in the app. For every other file set the nonce to the one that `launch:batch` prints, or it cannot be executed before the closing (step 7).

All of these work at any time, also while a value is wrong, a proposal is pending, or the RPC refuses to search old blocks: they read only the newest state.

| What happens | Command | Who signs |
| --- | --- | --- |
| Something is wrong, stop new days | `launch:batch --pause` | guardian |
| **An alert about a proposal that nobody can explain.** There is one hour, or 48 with the final delay | `launch:batch --cancel <id>`. The id is in the alert | guardian; or the owner, with `--by owner` |
| A listed stock's token has made its step (dividend, split) and the day is open | Nothing. **No guardian void after a step**: it would pay the averages, pushed prices included. The day voids by itself at settlement, at the opening prices | |
| An unscheduled closure becomes known before 9:30 ET | `launch:batch --void <market>[,<market>] --reason "<text>"`. **Tell nobody before it is executed**: see "A void" below | guardian |
| **Alert: a stock token or its oracle is paused before 9:30 ET** | Void that stock's markets within about three hours: `launch:batch --void <market>[,<market>] --reason "<text>"`, and **tell nobody before it is executed** (see "A void" below). If the pause lasts until the settlement, the day voids at the average of the last hour of trading, and a price that somebody pushed right before the pause would be paid. A guardian void pays the average since the listing instead, in which a short push hardly counts. The sooner, the less a push pays: in the review's test it lost its maker money after ten minutes, one hour and three hours, and gained after eleven. The cost: the stock's day is cancelled, also when the pause would have ended by itself. **Not after a dividend or split step** (has `uiMultiplier` changed, or is a new one announced in `newUIMultiplier`?): then the contract pays the opening prices by itself, and a guardian void would pay the pushed hours | guardian |
| **Base made no blocks for a while before 9:30 ET, and goes on** | `launch:batch --void-day <trading day>`, at once: see "The chain stood still" below. **Tell nobody before it is executed** | guardian |
| **Something is wrong with the pool, or deposits must stop** | `launch:batch --close-deposits`. At once nobody but the treasury can deposit. Withdrawals go on, and nobody can stop them. **A waiting proposal that sets the cap opens the pool again** once its hour is over, and anybody can execute it: the tool puts its cancellation into the same file, or says that it needs a second one. `launch:pool` does not say "closed" while such a proposal waits | guardian; is one prepared in the app, a second signer signs and executes it there |
| The team wants its money out | 1. `--pause` and `--close-deposits`. Do others have money in the pool? Say on the site that the team leaves, before you sign: they carry every later loss alone. 2. `launch:batch --withdraw now`: as much as the free cash pays at once. 3. Only after 2 was executed: `launch:batch --withdraw all` for the rest, through the queue, paid after the next traded sweep or 24 hours. A file that was made earlier has the old number of shares and fails. **3 is final.** It cannot be taken back. The queue takes no request under 10 USDC | guardian, then treasury |
| The RPC does not answer | Set the variable to the second provider's URL (`export RPC_8453=...`) and repeat the command | |
| The owner multisig may be in other hands | Cancel every proposal, pause, close deposits, tell the depositors, take the money out. Whoever has the owner can propose again every time | guardian, treasury |

**A void** pays every share its average price and gives the fees back. Whoever hears of it while trading is open buys the cheap side and gains for sure, with the pool's money. So the order is:

1. No word outside the signers: no commit, no post, no sentence to the traders.
2. All signers of the guardian come to one call with their devices ready. Only then is the file made and sent, read with `launch:read`, and its hash compared.
3. Sign and execute at once. Safe's app shows a waiting transaction to everybody who looks at the multisig, from the first signature on: from there to the execution it has to be a minute, not an hour.
4. Directly afterwards, publish the entry that the command printed in `docs/guardian-voids.md`, and tell the traders. Every void has its reason there. The hash on the chain shows that the reason was settled before.

**The chain stood still.** Our contracts go by the chain's time. When Base's sequencer stops and starts again, the chain's time can be behind the real one for a while. Then it is still "before 9:30" on the chain when the session has opened in New York, and whoever has seen the opening can trade with it. So, when blocks stop before the end of trading and come again:

1. **Make and sign the file while the chain still stands.** `bun run launch:batch --void-day 2026-12-28` needs the trading day and nothing else: it looks for the open markets itself and has its reason. Nodes go on answering with the last block, and signing in Safe's app needs no block. It prints the chain's time beside the computer's. All signers on a call, compare, sign, and leave the last signature to whoever executes.
2. **Execute with the first new blocks.** The guardian can void only while the chain's time is before 9:30 ET, and that can be a matter of minutes.
3. Too late? The chain refuses the file. The markets settle as always. Publish what happened.

A stop that ends well before 9:30 ET, with the chain's time caught up, needs no void. When in doubt before the open: void. It pays averages and gives the fees back, and the pool can lose up to the day's budgets.

**Coinbase moves to another registry.** The registry says whether a stock's price is paused. Our views keep the one that they were made with, so a new one needs new views, and to our contracts a stock with a new view is another stock. Without care one day would be listed twice, once for each view. In this order:

1. Check the new address with Coinbase's own announcement. Put it with its code hash into `contracts/config/chain.8453.json`, commit, and every signer pulls. `bun run launch:outside`.
2. `bun run launch:batch --registry`, signed by the **owner**; the delay in force; the second step.
3. `bun run launch:views --from <address> --broadcast ...` makes the new views. The record keeps the old ones as `formerViews`. `bun run launch:docs`, commit, pull.
4. **The guardian first:** `bun run launch:batch --correct canary` refuses and names the `--skip` commands that are missing. They leave out, for the new views, every day that the old ones have listed or can still list until the owner's batch is executed. Sign and execute them. `--new-views` in them keeps the old views going until then; a `--skip` without it is for both, and so is `--void-day`.
5. `bun run launch:batch --correct canary` again, signed by the **owner**: the new views go on the list and the old ones off it, in one batch. After the delay the second step. **Not before the skips are executed**, and if it is executed later than 12 hours after the delay, look first whether a further day has to be skipped: make the file again, it says so.
6. `--unskip` for the days that the old views have not listed. Days that they have listed go on with them, settle and pay.

If the old registry stops answering before that, the markets of the old views stop trading, and their days void two hours after the bell.

**Never after a dividend or split step**: see "Days to leave out". If a day has to be paused or left out as well, the void comes first: a pause makes people look for a reason. A `--pause` or a `--skip` by itself can be announced early. It touches no open market, and nobody gains from knowing it. Only do not give a reason that would also end a market which is open now.

**A frozen market.** If USDC's issuer freezes the address of a market that was traded, its money cannot move and its last sweep never comes. Then the factory lists no new day, for any stock, and the pool takes no deposit and pays no queue, until the issuer ends the freeze. No function writes the market off, and no multisig can help. What still works for users: they trade in the other open markets until 9:30 ET, those settle and pay, every claim there goes through, and a claim in the frozen market is kept and can be made again after the freeze. For the team: `--withdraw now` pays from the free cash. If the freeze does not end, the way out is a new deployment with new deployers and new multisigs. Say so on the site, and leave the old pages up so that everybody can claim.

**A wrong value on the chain** is no emergency move, it takes an hour, or 48 hours once the final delay is in force. Example: the close bounty should be 0.03 USDC instead of 0.02.

1. Change `bounties.close` to `"30000"` in the manifest. `bun run launch:manifest --check <path>`.
2. `bun run launch:batch --correct canary` (`launch` once the larger budgets are in force). It compares every setting with the chain and proposes only what differs, here one line: "Bounties: 0.03 USDC for settling a close". If it lists anything else, stop and find out why.
3. The owner signs. After the delay in force, which the command names, the printed `cast send` line.
4. `bun run launch:post-config`. It says that the manifest was changed after the deploy. That is right here.

**A wrong day in the calendar** goes the same way, with these differences. It gets a proposal of its own in the same file, with its own `cast send` line. A day that has markets can never be changed, and a proposal with such a day fails as a whole. So the command leaves out every day that anybody could list within the delay and 12 hours, and says so: first the guardian skips that day (`--skip all <day>`) or pauses, then the same command again. It prints until when the proposal has to be executed.

## When a step fails

| Step | What you see | What to do |
| --- | --- | --- |
| 1, 2 | A refusal before anything is sent | Nothing has happened. Correct what it names and start again |
| 1, 2 | "CI did not accept", with a green and a red run | One commit can have a run for each branch, and all have to be green. Open the red one and read why. A chance failure: "Re-run jobs", "Re-run failed jobs", about 15 minutes. A real fault: a new commit |
| 1, 2 | "CI has not run", "commit this" | The commit is not the one that CI accepted. Push it and wait: about half an hour |
| 2 | "go on with --continue", or the connection broke | `bun run launch:deploy --continue --broadcast --ledger --hd-path "<path>"`. It reads from the chain how far the deploy is. Never repeat it without `--continue` |
| 2 | "does not show the result ... yet" | The node is behind. Wait a minute, `--continue`, or another RPC |
| 2 | A transaction **failed** | The deployer is used up. Put the spare one into the manifest's `deployer` and go on with step 1. Its prediction is in the same commit, so there is no wait for CI. Do not run `launch:predict` again. If the spare is used up too: new accounts, `launch:predict`, commit, push, CI |
| 2 | "the chain and this manifest disagree" | Stop. The manifest or the commit was changed in between: go back to the one that was used |
| 3 | `launch:views`: "the chain refuses a view" | Nothing was sent. The token, its factory or Coinbase's registry does not answer: `bun run launch:outside` says which. Wait, or launch without that stock with a new manifest: the views of the others are not touched |
| 3 | `launch:views`: "is not there" | The answer was lost, or the node is behind. The same command again. It makes only what is missing |
| 3, 4 | "the view of ... is ..., and the record of the deploy has ..." | Stop. The record or the chain is not what it was: compare `contracts/deployments/8453.json` with the commit |
| any | "is for Robinhood Chain (4663)", "the RPC is of Robinhood Chain" | An old manifest or an old variable. Take the ones for Base. Nothing was sent |
| 3 | A difference | Do not set up. Nobody has money in it. Find the reason, deploy again with new accounts |
| 4 or later | The deploy itself was wrong | Take the money out. A new deploy needs new deployers **and three new multisigs**: these have sent transactions and are refused |
| 4 or later | The safeTxHash in the app is another one than `launch:read` prints | Nobody signs. Is the nonce the one in the app? Is it the Safe that the command names? If both are right, reject the transaction in the app, make the file anew and let another signer put it in. If it differs again, stop: the computer or the app of a signer may be in other hands |
| 4 | The setup transaction fails | Nothing of it is left, the delay is still 0. Make a new file and sign that. Do not send `propose` alone |
| 4 | `launch:post-config` names a pending proposal | `--cancel` with the id it prints. Without that anybody can execute it, for good |
| 4 or later | `launch:post-config`: "was executed, and no file of this checkout had it" | Is `8453-proposals.json` the newest one? If so, somebody else has used the owner multisig: see Emergency |
| 4 or later | The second step of a calendar correction fails with `DayLocked` | Somebody has listed one of its days first. `--cancel` that proposal and run `--correct` again: it leaves the day out |
| 5 | A deposit fails with `Slippage` | The file is old, or somebody has traded since. Make a new one after the evening's last sweep |
| 5 | `launch:batch` writes no deposit file: "more than 1% apart" | Open trades have pushed the price. Wait for the evening's last sweep, then make, sign and execute it before the first trade |
| 5 | `DepositsFrozen` | A traded day is open and past 9:00 ET. After the evening's last sweep it works again |
| 6 | The switch stops | It names the way back. The contracts do not mind: listing is still paused |
| 7 | No markets at 20:15 ET on Sunday (after a trading day: 15 minutes after its bell) | Read the refusal in the keeper's log. `ReferenceStale`: the feed has not written, wait. `NoMarketsOpened`: the pool is too small, deposit or lower the budgets. `ListingIsPaused`: step 7 |
| 7 | Still none at 8:15 ET | The launch day is lost, nothing else. The guardian pauses. It can move to 2026-12-30 or 2026-12-31 with the replay report to 2026-12-23. Any other day needs a new report of 30 days first ("The launch moves to another day") |
| 8 | No result at 16:35 ET | An alert is open. Anyone can settle: start the spare keeper, or without one restart the keeper on the host. After 18:00 ET the day can be voided, and every share is paid at its average price |

### USDC was sent with "Send"

- **To the pool.** It is not lost, but it counts nowhere. If the pool has no shares yet, make the test deposit. Then:
  1. **Close deposits first**, `bun run launch:batch --close-deposits` (guardian). Everybody can see the money, and whoever deposits before it is booked gets a part of it. The tool refuses to book while deposits are open.
  2. `bun run launch:pool`: does anybody else hold shares? `bun run launch:batch --book` says how much of the money would go to them, for good. Book only if nobody has come in since the transfer, or if that part is small enough to lose.
  3. Open deposits again with `--deposit-cap 10000`: one hour, or 48 with the final delay.
- **To the router, the factory, a market or any other contract.** It is lost. No one can take it out, the team included.
- **A deposit with another receiver.** The shares belong to that account. Only its owner can give them back.

### The launch moves to another day

Nothing on the chain has to change: the calendar runs to the end of the next quarter, and the launch date is not stored there. The guardian keeps listing paused until then. Go on using the manifest of the deploy for every `launch:batch` and `launch:post-config`. Only the full fee and the final delay follow from the new day: before `--full-fee` put `launchDate`, `fees.launchPeriod.endDate` and `timelock.finalDelayBy` of the new day into it. For any other day than 2026-12-28 take over `signoffs.replay` from the second manifest as well, or every tool refuses the manifest. The sign-off for a new date needs a second manifest, and its replay report has to cover the 30 trading days that end 7 days before the new date.
