# Launch runbook

For a launch on Monday 2026-12-28. **The setup was moved forward from Sunday 2026-12-27 to Friday 2026-12-25:** read "Sunday" as Friday in steps 1 to 7. The feeds still write again on Sunday at 20:00 ET, and the first listing waits for them. New York is UTC-5 on these days. The design behind each step is in the [M8 spec](../docs/superpowers/specs/2026-12-21-closari-m8-security-launch-design.md), §8.

**The plan in numbers:** 100 USDG of the team in the pool, deposits of everybody until the pool is worth 10,000 USDG, three stocks, one market a stock ("does it close above the price at the listing?"), 3 USDG a market. A day costs the pool 9 USDG at most, however much money is in it: more deposits change no budget. The amounts below are of this plan. The tools read them from the manifest and the chain, so when the plan grows, their output counts and not this text.

All commands are for **Git Bash**, on Windows too. In PowerShell `"$RPC_4663"` is empty.

**Five rules**

1. One person reads the steps out, another one does them. Nobody skips a check because the last one passed.
2. No multisig sends a transaction before the deploy is recorded (step 3). The deploy refuses a multisig that was used.
3. **Never send USDG to a contract with "Send".** Money goes in only with the files of step 5. A plain transfer to the pool is visible to everybody and belongs to nobody until it is booked: whoever deposits in between takes a part of it, most of it with a large deposit. What to do if it happened is [below](#usdg-was-sent-with-send). **It comes out only with `launch:batch --withdraw`**, never with a call that somebody types into Safe's app: `withdrawInstant` with all shares leaves everything that open markets pay back later to nobody, for good (up to 70,000 of 300,000 USDG in the audit's test). The tool sends the last shares through the queue.
4. **Use a file once, then delete it.** A deposit that is signed twice pays twice, and an old `resume.json` still works after a later pause. Look at the Safe's history before anybody signs again.
5. A step that fails stops the launch until its row under [When a step fails](#when-a-step-fails) is done. The contracts cannot be changed, and no step has to be finished in a hurry: the launch day can move.

## The days

| When (ET) | When (UTC) | What | Who |
| --- | --- | --- | --- |
| By Sat evening | By Sat evening | [Everything that has to wait for somebody](#before-sunday): addresses predicted, CI green on that commit | all |
| Sun, from 10:00 | Sun, from 15:00 | Deploy, checks, setup (steps 1 to 4) | deployer, guardian, owner |
| Sun, after the setup | | Money (step 5) | treasury |
| Sun, after the money | | Services on mainnet, live checks (step 6) | host |
| Sun, before 20:00 | Mon, before 01:00 | Listing is resumed (step 7) | guardian |
| Sun 20:00 | Mon 01:00 | The price feeds write again. The keeper lists Monday within minutes | nobody |
| **Mon 08:30** | **Mon 13:30** | **Last moment to list Monday** | |
| Mon 09:00 | Mon 14:00 | The late fee starts to rise. The pool takes no deposits from here on | |
| Mon 09:30 | Mon 14:30 | Trading ends. The session opens | |
| Mon 16:00 | Mon 21:00 | The bell | |
| Mon 16:05 | Mon 21:05 | The keeper settles the day, then pays and sweeps | nobody |
| Mon 18:00 | Mon 23:00 | A day that is still not settled can be voided by anyone | |
| Mon evening | Tue | Does the pool need money? The budgets stay (step 8) | treasury |

## Before Sunday

**The multisigs and their signers**

1. **Three multisigs**, made in Safe's app on Robinhood Chain (4663): owner, guardian, treasury. Version 1.5.0 or 1.4.1. Choose "Pay now", so that they are on the chain. No modules, no guards. The owner and the guardian share no signer. Then leave them alone (rule 2).
2. **Nobody tries their key before Sunday, so everybody signs once on Sunday, before the pool's money goes in.** The guardian and the depositor are fixed for good by the deploy. If too few signers can sign, the deploy is useless, and money that is in the pool already is lost. So the signatures of steps 4 and 5 are spread:

   | File | Multisig | Who signs |
   | --- | --- | --- |
   | `--pause` | guardian | its signers 2 and 3 |
   | `--setup` | owner | its signers 2 and 3 |
   | `--test-deposit` (10 USDG), then `--test-withdrawal` | treasury | two for the one, two for the other, so that all three have signed once |

   The numbers are the order in the manifest. Signer 1 of the owner and signer 1 of the guardian are signers of the treasury too, and prove their key there. Is that different in your manifest: spread the signatures so that every name has signed once. **Somebody cannot sign: stop before `--fund`.** Only 10 USDG are at risk then. The way out is a new deploy with new deployers and new multisigs.

   *An option, not a part of the plan:* a practice Safe with the same owners and the same threshold shows the same before the deploy. `LAUNCH_MANIFEST=<path> RPC_4663=<url> bun run launch:batch --try --safe <throwaway address>` says whether the deploy would accept a Safe made this way, and writes a file with two calls that change nothing. Its signers read it with `RPC_4663=<url> bun run launch:read <file> --nonce <n> --no-manifest`.

   **The first real signature is also the first look at the hashes** in the real app and on the real devices: the pause. Take the time for it. If a hash differs although nobody did anything wrong, the app makes the transaction in another way than our tool thinks: nobody signs, and the team looks into it. Nothing is lost at that point.
3. Every signer can run `bun run launch:read <file> --nonce <n>` in a checkout of this repository. It says in words what a file does, and it refuses a file that is for none of the three multisigs or that names itself anything but what our tool writes. It needs the newest commit: the record of the deploy in it names the multisigs.

**Accounts and money**

4. **Three fresh accounts** on a hardware wallet that never sent a transaction: the deployer, a spare deployer, the staking deployer. Each is used once at most and then retired. The staking deployer needs nothing until $CLSR exists; if its key is lost, these contracts can never have staking.
5. **Try the hardware wallet** with another account of the same device: turn on the setting for contract data ("blind signing") in its Ethereum app, and send 0 ETH to yourself on 4663 with `cast send <own address> 0x00 --rpc-url "$RPC_4663" --ledger --hd-path "<path>"`. A fresh account on a used device always needs its `--hd-path`.
6. **ETH on 4663:** gas costs little there (0.02 gwei on 2026-12-24, and the deploy uses about 29 million gas).

   | Account | ETH |
   | --- | --- |
   | Deployer | 0.002. `launch:deploy` asks for twice what it expects to use, and says how much is missing |
   | Spare deployer | Nothing. It gets the same only when it is needed |
   | Whoever executes for a multisig, one signer of each | 0.0005 |
   | Keeper | 0.003 |
   | Relayer | 0.001 |
7. **USDG on 4663:** 105.01 in all: 100 for the pool, 5 for the bounty fund (41 days of three stocks), and a cent for rounding. Only 20 USDG go to the treasury now. The other 85.01 follow after the test on Sunday.

**The commit**

8. **The manifest**, outside the repository, with every value and sign-off filled in. `bun run launch:manifest --check <path>` finds nothing but what is needed later. **No spare keeper, or no backup outside the host, on the first day?** Then say so: `service.hotSpare` and `service.keeper.spareFundingWei` are `null`, or `service.backupTarget` is, and somebody accepts it by name and date in `signoffs.reducedOperations`, with `"spareKeeper": "launch without a spare keeper"` or `"backup": "launch without an off-host backup"`. The checks then show a notice.
9. On the computer that deploys: a clean checkout, `bun install --frozen-lockfile`, `LAUNCH_MANIFEST` set to the manifest's path, and an archive RPC in the variable that the manifest names. The checks read old blocks.
10. **Saturday evening, on the server: the rehearsal with the real manifest.** After the three real multisigs exist, and before the next point: `RPC_4663=<url> bun run launch:dry-run --manifest <path>`. It goes through this whole runbook on a copy of the chain in about three minutes, and sends nothing to the chain itself. It takes the real deployer, multisigs, owners and thresholds, so it is the best check of them that there is. Then read `contracts/launch-rehearsal/rehearsal.log`: it shows every command with what you will see on Sunday.

    *Good:* its last lines are "the whole launch went through on a copy of the live chain". Anything else is cleared up before the addresses are committed.
11. **Predict, commit, push, and wait for CI:** `bun run launch:predict --spare <spare deployer>` writes `contracts/deployments/4663.predicted.json` with the addresses of both deployers. Commit it. The deploy takes only a commit on which CI is green, and a full CI run takes about half an hour. Nothing may be committed after that until the deploy is done.
12. `bun run launch:check --offline` ends with "nothing speaks against going on": the manifest, the signed replay, the licence, the prediction and CI. `bun run launch:deploy` without `--broadcast` passes as well: it runs every check against the chain and sends nothing.
13. **The host** is prepared (infra/README.md, "Mainnet on the shared host", steps 1 to 6), webhooks tried, one backup made.

## 1. Rehearse

Delete everything in `contracts/launch/`. Then `bun run launch:deploy`.

*Good:* the addresses are the ones that everybody has on paper, and the summary names the right owner, guardian, treasury and depositor. **A wrong depositor can never be corrected.**

## 2. Deploy

`bun run launch:deploy --broadcast --ledger --hd-path "<path>"`. Compare the summary once more, type the phrase, confirm 11 transactions on the device.

*Good:* "the record is written". *Undo:* none. A deploy with a wrong value is left unused, and a new one is made with new accounts.

## 3. Check what is there

`bun run launch:post-deploy` and `bun run launch:code`. Commit `contracts/deployments/4663.json` and push it, so that every signer has it.

Then tag the commit that was deployed. It is the one in the record, not the one that added the record:

    git tag -a v1.0.0 "$(bun -e 'console.log(require("./contracts/deployments/4663.json").commit)')" -m "Closari 1.0.0, deployed on Robinhood Chain (4663)"
    git push origin v1.0.0

In the evening, put the date into `CHANGELOG.md`, and on GitHub under "Releases" make a release from the tag with that text.

*Good:* both pass. From here on the multisigs may be used. `launch:post-deploy` is for this moment only: it also asks that nobody but the treasury can deposit, which changes in step 6. Later the check is `launch:post-config`.

**At any time from now on**, while the multisigs sign: `bun run launch:verify --send` publishes the sources of the contracts, so that everybody can read them. It runs only in a clean checkout whose `contracts/` is that of the deploy's commit, because the code does not show a comment. Before it sends anything it compiles each request on its own and compares the result with the deployed code. When Sourcify already has sources for one of our addresses, it compares them with ours and names every difference. The sources go to Sourcify, which needs no key. The chain's explorer (robinhoodchain.blockscout.com) takes them from there by itself, by its own documentation. To send them there directly as well, put `"explorerUrl": "https://api.blockscout.com/v2/api"` and `"explorerApiKeyEnv": "BLOCKSCOUT_API_KEY"` into the manifest's `chain.verification` before the deploy, and set that variable to a key from dev.blockscout.com. The key never goes into a file of this repository. Markets need nothing: the explorer knows their code as a proxy and leads to `LMSRMarket`.

*Good:* "the sources are published". *If it fails:* **nothing waits for it.** Go on with step 4 and run the same command again later. It says which contract is open and why, and leaves out what Sourcify has already.

## 4. Set up, at once

Until this step is done the timelock has no delay, and anyone may list a day. So do both parts one after the other.

Each part is the same movement:

- the command tries the calls on a copy of the chain, writes a file and prints what it does;
- one signer opens the file in the multisig's Safe, under "Transaction Builder". The app then has a transaction with a nonce;
- **every signer** runs `bun run launch:read <file> --nonce <the nonce in the app>` on their own computer, best with an RPC in `RPC_4663`. Its lines, the printed ones and the app show the same calls, and the Safe's address is the one of the app. When it ends with an error, nobody signs;
- **the calls hash is compared by voice.** The command prints it, five groups of four, and `launch:read` works it out again from the file. Whoever made the file reads it to the signers on a call, or sends it another way than the file: somebody who can change the file on its way can change a message beside it too. One different digit: nobody signs;
- **every signer compares what is queued, before signing.** The file is not what they sign: whoever put it into the app could have queued other calls. In the app: open the transaction, tab "Hashes" (part of its details); the nonce and the **safeTxHash** are the ones of `launch:read`, character by character. On the hardware wallet: the **domain hash** and the **message hash** are the ones of `launch:read`. One difference: nobody signs, and the transaction is rejected in the app;
- they sign. **Whoever executes compares the safeTxHash once more**, right before.

1. `bun run launch:batch --pause`, signed by the **guardian**, signers 2 and 3: no day is listed yet.
2. `bun run launch:batch --setup`, signed by the **owner**, signers 2 and 3: two calls, `propose` and `execute`, in one transaction. They must stay in one transaction.
3. `bun run launch:post-config`, and commit `contracts/deployments/4663-proposals.json`. This file has the ids of our own proposals. The check needs it to tell them from foreign ones.

*Good:* the last line is "everything is as the manifest says, and no proposal is pending", and `echo $?` right after the command says 0. In every other case it says 1, and the last lines say what is wrong. A pending proposal always comes last, with the command that cancels it. *Undo:* `--correct canary` (below), one hour each. No money is in yet.

## 5. Put the money in

All signed by the **treasury** (or by the manifest's depositor). In this order; the tool refuses another one.

1. `bun run launch:batch --test-deposit`: 10 of the 100 USDG go in, signed by two of the three. Look at the treasury's pool shares: 9.999.
2. `bun run launch:batch --test-withdrawal`: about half comes back, 4.99 USDG. The third signer is one of the two who sign it. The way out works.

   **Stop here and count:** has every signer of all three multisigs signed once today? Only then go on.
3. **Only now** the rest of the USDG goes from your wallet to the treasury multisig, with an ordinary "Send". The multisig is not a contract of ours: here "Send" is right.
4. `bun run launch:batch --fund`: the rest of the opening amount.
5. `bun run launch:batch --bounties`: 5 USDG for whoever lists and settles. A day of three stocks pays 0.12. This money cannot be taken out again.
6. `bun run launch:post-config` again. It says that deposits are closed: nobody but the treasury can deposit yet.

*Good:* the pool is worth 100 USDG, "nothing to do: the pool holds 100 USDG, and 69 USDG are enough". *Undo:* `--withdraw <shares>`, and `bun run launch:pool` afterwards, which says whether the next day can still be listed. Everything: see Emergency.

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

*Good:* "deposits        are open for everybody up to 10,000 USDG in all", and no proposal is pending. *Undo:* `bun run launch:batch --close-deposits`, signed by the **guardian**, at once. It cancels the proposal too, if it still waits.

**No legal yes, or it is after 18:30 ET?** Leave it out and go on with step 7: nothing waits for it, and the markets do not need it. The pool opens on another day with the same four points. Does the manifest say `"depositCap": "0"`: then the pool is meant to stay closed, and the cap goes into the manifest first.

## 7. Open

`bun run launch:check --live`, with the second provider's URL in `RPC_4663_SECOND`. It checks the contracts, the settings, the money, the site, the API, the MCP server and both RPCs, and then asks four or five questions that only a person can answer. Type "yes" only for what you have seen. What it cannot read counts as open.

*Good:* "nothing speaks against going on". Otherwise it names each open point and who supplies it, and listing stays paused.

`bun run launch:batch --resume`, signed by the **guardian**. It is written only while every value is the manifest's and no proposal is pending, the one that opens deposits included.

On Sunday nothing happens yet: a listing is refused (`ReferenceStale`) until the feeds write at 20:00 ET. Then the keeper lists three markets.

*Good, at 20:15 ET (01:15 UTC):* NVDA, TSLA and PLTR have one market each, the pool has reserved 9 USDG, no alert is open. *Undo:* `bun run launch:batch --pause` stops new days. Open markets go on, settle and pay.

**The last thing on the evening on which deposits open: keep the closing ready.** With a file made in advance the guardian can close the pool in a minute instead of ten.

1. After `--resume`: `bun run launch:batch --close-deposits`. The file opens in the guardian's Safe as always, and every signer compares it.
2. **One** signer signs it, and nobody executes it. In the emergency any other signer signs and executes it in one go. *Not with all signatures:* they are public in Safe's service, and with all of them anybody at all could send the transaction and close the pool.
3. **It holds the guardian's next nonce.** A Safe executes its transactions in the order of their nonces, so everything that comes later would wait behind it: a `--pause`, a `--void`, a `--skip`. So for every other file of the guardian, **set the nonce in the app back to the Safe's next one**, which `launch:batch` prints as `nonce`. `launch:read` warns when the app shows a later one. The app then shows two transactions with the same nonce. The one that is executed counts, and the other one is void.
4. After every other transaction of the guardian the prepared one is used up. Prepare a new one at the end.

It does not help against a transfer that went to the pool by mistake: programs see that at once, and in the review's test 963 of 1,000 USDG were lost that way. Only rule 3 helps there.

## 8. Every evening

1. After 16:05 ET: every stock has a result, with the round and its time, and every market is swept.
2. **Does the pool need money?** `bun run launch:pool`. Its last line says "nothing to do", or how much to top up and with which command. It goes by **what the pool holds**: its free cash and the budgets in open markets together. This figure stands still from the last sweep of one evening to the next one, so the answer is the same at any time in between. The free cash alone falls when a day is listed, without any loss. What waits in the queue for withdrawals is taken off.

   **Not all of it is the team's.** The line "whose money" says how much belongs to others. They can take it out at any time, so the tool warns when the team's part alone would be under the mark: have that much ready. More money in the pool is no reason for larger budgets: they stay at 3 USDG a market (point 3).

   | The pool holds | What the tool says |
   | --- | --- |
   | 69 USDG or more | Nothing to do |
   | Less than 69 | Top up to 100. One more bad day would close the markets |
   | Less than 60, and no day is listed | No day can be listed at 3 USDG a market: a market may take 5% of the pool |
   | Listing is paused | No amount: the team wants its money out, or needs none now |
   | A traded day waits for its sweeps, from 9:00 ET on | Look again after tonight's last sweep. What the day costs is not known before that. If it could close the markets, the tool says so: have the money ready |

   **Make, sign and execute a top-up in one go, between the evening's last sweep and the first trade.** A file older than that evening is made anew, also when some have signed it. Trades push the price that a deposit pays, and somebody can do that on purpose. So the file asks for at least 99.9% of the shares of that moment, and `launch:batch` writes none while the prices for a deposit and for a withdrawal are more than 1% apart. In a pool of 100 USDG a trade of about 1 USDG is enough for that. From 9:00 ET until the last sweep the pool takes no deposit at all.
3. **Larger budgets: not while this pool is open to others.** They stay at 3 USDG a market. The larger the budgets, the more a depositor can lose to somebody who pushes the price just before the deposit, and this contract has no limit against it. Larger budgets together with deposits of everybody need a new contract with a limit on deposits at pushed prices, so a new deployment. The tool says so at `--budgets` too. What follows is only for a pool that is closed to others and stays closed.

   Not before a clean day: every stock settled from a round, no void other than `TIE_ZONE` or `CORP_ACTION`, no alert above warn. The launch plan has the same budgets for the launch day and for later, so `--budgets launch` says "nothing changes" until the manifest is changed: `budgetAbove` and `budgetRange` of each stock, and `pool.openingAmount`. `bun run launch:manifest --check <path>` then says what pool they need: 230 USDG for 10 a market with one market a stock, and 7,250 for 250 with three (spec §8.7). Top up first. The guardian pauses before the bell, or the keeper lists the next day with the old budgets. Then `bun run launch:batch --budgets launch`, signed by the **owner**. One hour later anybody with a little ETH sends the second step with the `cast send` line that the tool printed, with their own `--hd-path`; `bun run launch:post-config --budgets launch`; the guardian resumes before 8:30 ET. The way back is `--budgets canary`.
4. **More stocks.** The pool needs the larger of budget / 5% and day / 20% (`pool.limits`), plus the budgets of all stocks but the last one. Five stocks need 87 USDG at 3 a market and one market a stock. With less, somebody can keep the last stock from being listed with small trades.

   **All stocks of a day are listed together, right after the sweep.** The keeper does that by itself. Whoever lists by hand lists all three in one go. If one is listed and traded and another one follows much later, for example after a weekend, one waiting withdrawal of 10 USDG can block the late one until the next sweep. Nothing is lost then: the stock has no market that day.
5. **The final delay**, if it did not come with the opening of the pool (step 6): when the launch is stable and by the manifest's `finalDelayBy` at the latest. Settle every correction before signing, afterwards it takes 48 hours. `bun run launch:batch --final-delay`, one hour, the second step, `bun run launch:post-config --delay final` (with `--budgets launch` if they were raised). Then the texts say 48 hours.

**After every transaction of a multisig, and after every second step:** `bun run launch:post-config`, with `--budgets launch` if they were raised. It says which delay is in force; with `--delay final` it takes only the 48 hours. Between a proposal and its second step it names that one proposal as pending and nothing else. After every proposal also commit `contracts/deployments/4663-proposals.json`. A proposal never expires, and anybody can execute one that is ready: this check is what finds one that was forgotten.

## Days to leave out

Whoever knows before 9:30 ET that a day will be void can trade on it.

- **A void for a tie, a dividend or a split** pays every share the market's opening price and gives the fees back. No trade can move that price, so the pool keeps its budget. But somebody who foresees the void can still buy the side that has fallen since the opening, and gains at the expense of the traders who bought it before (214 USDG in the audit's test).
- **Every other void** (by the guardian, for a paused oracle, or because no usable price came) pays an average, which can be pushed. It costs the pool almost the whole day's budget (98% in the review's test), and other traders pay as well.

So the guardian leaves such a day out: `bun run launch:batch --skip <ticker|all> <day>`.

- **A dividend or split step of a stock, whatever the hour:** skip that stock's ex-day, `launch:batch --skip <ticker> <ex-day>`, executed before the bell of the trading day before. The step normally comes on the evening before, between about 20:15 and 21:15 ET. When the alert says that it has been applied, `launch:batch --unskip <ticker> <ex-day>` opens the day again, until 8:30 ET, and the keeper lists it. Or leave the day out.
- An announced closure, or an early close: `all`.
- **A price feed that has died:** every day of that stock, `--skip NVDA 2027-03-10..2027-03-31`. The stock cannot be taken off the list, because the contract asks the feed for a price even then. The range goes to the last day of the calendar on the chain; when the calendar gets another quarter, skip that one first.

**As soon as a company announces an ex-day:** enter it with its source in `packages/core/src/calendar/steps.ts` and deploy keeper and indexer. Without the entry no alert comes, and the keeper lists the day. The token gives no notice: on NVDA's ex-day 2026-12-02 it showed no pending change when the day was listed, and the new multiplier came at 20:15:54 ET.

**On the last trading day of every month, look for ex-days that nobody has entered yet,** for every listed stock and the next two months, at the company's own investor page. Enter each one and skip it at once. Of the launch stocks NVDA pays a dividend every quarter: the last one had the record date 2026-12-02, and the next date comes with the results at the end of February, normally for a day in March. TSLA has never declared or paid a cash dividend (Form 10-K for 2025, Item 5, filed 2026-01-29, accession 0001628280-26-003952), and neither has PLTR (Form 10-K for 2023); look all the same. Before another stock is added, look up its days first. It is not enough that our keeper leaves a day out: anybody can list it.

**A dividend or a split, step by step.** For an ex-day on Thursday, 2027-03-11:

1. Before Wednesday's bell: note the token's multiplier, `cast call <token> "uiMultiplier()(uint256)" --rpc-url "$RPC_4663"`, and execute `--skip NVDA 2027-03-11`.
2. On Wednesday evening the alert says that the step has been applied. To see it yourself, ask again: the number has changed. No alert and no change: the day stays skipped.
3. Only then `--unskip NVDA 2027-03-11`, until 8:30 ET on the day itself. The keeper lists it with the new multiplier, and it settles like any other.
4. No signers in the evening, or a doubt: leave the day out. One stock less for a day is no loss.
5. A step that comes in the session itself, after 9:30 ET: the day stays skipped.

**If the day was listed all the same, no guardian void after the step.** From the step on nobody can trade, and the day voids by itself at the opening prices, which nobody can push. A guardian void pays the average since the listing instead, with every hour in which somebody has pushed the price.

**A skip has to be executed before 16:00 ET on the trading day before** (13:00 ET if that one closes early). Right after the bell the keeper lists the next day, and for a day that is listed the tool refuses the skip: it would change nothing. An ex-day that stands in `steps.ts` is held back by the keeper, so there a late skip still works as long as nobody else has listed the day. If the time is too close, `--pause` first. `bun run launch:pool` shows the days that are left out.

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
| **Something is wrong with the pool, or deposits must stop** | `launch:batch --close-deposits`. At once nobody but the treasury can deposit. Withdrawals go on, and nobody can stop them. **A waiting proposal that sets the cap opens the pool again** once its hour is over, and anybody can execute it: the tool puts its cancellation into the same file, or says that it needs a second one. `launch:pool` does not say "closed" while such a proposal waits | guardian; is one prepared in the app, a second signer signs and executes it there |
| The team wants its money out | 1. `--pause` and `--close-deposits`. Do others have money in the pool? Say on the site that the team leaves, before you sign: they carry every later loss alone. 2. `launch:batch --withdraw now`: as much as the free cash pays at once. 3. Only after 2 was executed: `launch:batch --withdraw all` for the rest, through the queue, paid after the next traded sweep or 24 hours. A file that was made earlier has the old number of shares and fails. **3 is final.** It cannot be taken back. The queue takes no request under 10 USDG | guardian, then treasury |
| The RPC does not answer | Set the variable to the second provider's URL (`export RPC_4663=...`) and repeat the command | |
| The owner multisig may be in other hands | Cancel every proposal, pause, close deposits, tell the depositors, take the money out. Whoever has the owner can propose again every time | guardian, treasury |

**A void** pays every share its average price and gives the fees back. Whoever hears of it while trading is open buys the cheap side and gains for sure, with the pool's money. So the order is:

1. No word outside the signers: no commit, no post, no sentence to the traders.
2. All signers of the guardian come to one call with their devices ready. Only then is the file made and sent, read with `launch:read`, and its hash compared.
3. Sign and execute at once. Safe's app shows a waiting transaction to everybody who looks at the multisig, from the first signature on: from there to the execution it has to be a minute, not an hour.
4. Directly afterwards, publish the entry that the command printed in `docs/guardian-voids.md`, and tell the traders. Every void has its reason there. The hash on the chain shows that the reason was settled before.

**Never after a dividend or split step**: see "Days to leave out". If a day has to be paused or left out as well, the void comes first: a pause makes people look for a reason. A `--pause` or a `--skip` by itself can be announced early. It touches no open market, and nobody gains from knowing it. Only do not give a reason that would also end a market which is open now.

**A frozen market.** If USDG's issuer freezes the address of a market that was traded, its money cannot move and its last sweep never comes. Then the factory lists no new day, for any stock, and the pool takes no deposit and pays no queue, until the issuer ends the freeze. No function writes the market off, and no multisig can help. What still works for users: they trade in the other open markets until 9:30 ET, those settle and pay, every claim there goes through, and a claim in the frozen market is kept and can be made again after the freeze. For the team: `--withdraw now` pays from the free cash. If the freeze does not end, the way out is a new deployment with new deployers and new multisigs. Say so on the site, and leave the old pages up so that everybody can claim.

**A wrong value on the chain** is no emergency move, it takes an hour, or 48 hours once the final delay is in force. Example: the close bounty should be 0.03 USDG instead of 0.02.

1. Change `bounties.close` to `"30000"` in the manifest. `bun run launch:manifest --check <path>`.
2. `bun run launch:batch --correct canary` (`launch` once the larger budgets are in force). It compares every setting with the chain and proposes only what differs, here one line: "Bounties: 0.03 USDG for settling a close". If it lists anything else, stop and find out why.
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
| 3 | A difference | Do not set up. Nobody has money in it. Find the reason, deploy again with new accounts |
| 4 or later | The deploy itself was wrong | Take the money out. A new deploy needs new deployers **and three new multisigs**: these have sent transactions and are refused |
| 4 or later | The safeTxHash in the app is another one than `launch:read` prints | Nobody signs. Is the nonce the one in the app? Is it the Safe that the command names? If both are right, reject the transaction in the app, make the file anew and let another signer put it in. If it differs again, stop: the computer or the app of a signer may be in other hands |
| 4 | The setup transaction fails | Nothing of it is left, the delay is still 0. Make a new file and sign that. Do not send `propose` alone |
| 4 | `launch:post-config` names a pending proposal | `--cancel` with the id it prints. Without that anybody can execute it, for good |
| 4 or later | `launch:post-config`: "was executed, and no file of this checkout had it" | Is `4663-proposals.json` the newest one? If so, somebody else has used the owner multisig: see Emergency |
| 4 or later | The second step of a calendar correction fails with `DayLocked` | Somebody has listed one of its days first. `--cancel` that proposal and run `--correct` again: it leaves the day out |
| 5 | A deposit fails with `Slippage` | The file is old, or somebody has traded since. Make a new one after the evening's last sweep |
| 5 | `launch:batch` writes no deposit file: "more than 1% apart" | Open trades have pushed the price. Wait for the evening's last sweep, then make, sign and execute it before the first trade |
| 5 | `DepositsFrozen` | A traded day is open and past 9:00 ET. After the evening's last sweep it works again |
| 6 | The switch stops | It names the way back. The contracts do not mind: listing is still paused |
| 7 | No markets at 20:15 ET | Read the refusal in the keeper's log. `ReferenceStale`: the feed has not written, wait. `NoMarketsOpened`: the pool is too small, deposit or lower the budgets. `ListingIsPaused`: step 7 |
| 7 | Still none at 8:15 ET | Monday is lost, nothing else. The guardian pauses, and the launch moves to the next full trading day |
| 8 | No result at 16:35 ET | An alert is open. Anyone can settle: start the spare keeper, or without one restart the keeper on the host. After 18:00 ET the day can be voided, and every share is paid at its average price |

### USDG was sent with "Send"

- **To the pool.** It is not lost, but it counts nowhere. If the pool has no shares yet, make the test deposit. Then:
  1. **Close deposits first**, `bun run launch:batch --close-deposits` (guardian). Everybody can see the money, and whoever deposits before it is booked gets a part of it. The tool refuses to book while deposits are open.
  2. `bun run launch:pool`: does anybody else hold shares? `bun run launch:batch --book` says how much of the money would go to them, for good. Book only if nobody has come in since the transfer, or if that part is small enough to lose.
  3. Open deposits again with `--deposit-cap 10000`: one hour, or 48 with the final delay.
- **To the router, the factory, a market or any other contract.** It is lost. No one can take it out, the team included.
- **A deposit with another receiver.** The shares belong to that account. Only its owner can give them back.

### The launch moves to another day

Nothing on the chain has to change: the calendar runs to the end of the next quarter, and the launch date is not stored there. The guardian keeps listing paused until then. Go on using the manifest of the deploy for every `launch:batch` and `launch:post-config`. The sign-off for a new date needs a second manifest, and its replay report has to cover the 30 trading days that end 7 days before the new date.
