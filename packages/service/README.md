# @closari/service

Code shared by the keeper, the indexer and the API (M5a spec D3): JSON-line logging, the alert catalogue (`ALERT_CODES`: every code, its severity and what to do), the alert sink and `AlertBook`, revert decoding and safe error text, env parsing, `connect`/`connectRead`, contract discovery, the adaptive `eth_getLogs` pager (spec §6.3), `mapLimit` and `buildId`. Tests: `bun test packages/service`.
