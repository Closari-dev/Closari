# Security

## Report a fault in private

Please do not open a public issue for a fault that somebody could use. Report it with GitHub's private form: on the
repository's page, **Security**, then **Report a vulnerability**
([direct link](https://github.com/Closari-dev/Closari/security/advisories/new)). Only you and the maintainers can read it.

If the form is not there, open an issue that says only that you would like to report a fault in private, without any detail.

Helpful in a report: the commit or the contract's address, what somebody can gain or break, and the steps or a test that
shows it. Please try it on a local node or a copy of the chain, never with other people's money on the live chain.

We confirm a report, tell you what we find, and name you in the advisory if you wish. There is no paid programme for
reports.

## What counts

- The contracts in `contracts/src`: anything that moves, blocks or falsifies money, a price or a settlement.
- The API, the MCP server, the relayer, the keeper and the site: anything that signs, sends or shows something other than
  what the user asked for, that gets around a limit, or that shows a secret.
- The tools in `scripts/launch`: anything that lets a signer sign something other than what the tool shows.

Known limits and accepted risks are written down already: "Honest boundaries" in the [README](README.md) and
[security/triage.md](security/triage.md). A new way to use one of them is still worth a report.

## State of the reviews

The contracts have not had an external review yet. The tests, the static analysis and their results are in this repository.
The contracts cannot be upgraded: after a fault, listing is paused, open markets run to their end, and a new version is
deployed.

Only the newest version is looked after. Versions are in the [CHANGELOG](CHANGELOG.md).
