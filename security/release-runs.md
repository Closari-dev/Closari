# Release-strength runs

The `release` workflow (`.github/workflows/release.yml`, started by hand) runs every invariant suite at 50,000 runs × depth 200, split into shards whose runs add up to 50,000, each with its own seed; every fuzz test at 100,000 runs; and the ffi differential fuzz at 10,000 runs (M8 spec D5). It runs on the review commit and again on the deploy commit. A failure stops the release; its shrunk counterexample becomes a unit test before the fix.

To record a run, download the run's `release-runs` artefact and paste its rows and totals here, newest run on top. Re-run any shard with the same seed: `bun run scripts/release/run-suite.ts --name <job> --seed <seed>`.

| Date | Label | Commit | Suite | Shard | Runs × depth | Seed | Wall time | Result |
|---|---|---|---|---|---|---|---|---|
