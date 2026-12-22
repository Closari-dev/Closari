import { describe, expect, test } from "bun:test";
import { getAddress } from "viem";
import { getAccount, getBuilder, getPositions } from "../../src/tools/account.ts";
import { MARKET, OWNER, POSITIONS } from "../fixtures.ts";
import { connect, env, structured, textOf } from "../support.ts";

// closari_get_account needs only lp.owedWithdrawal and queuedRequests; every other field passes through.
const ACCT = { account: OWNER, pnl: [], lp: { owedWithdrawal: "0" }, queuedRequests: [] };
const tools = [getPositions, getAccount, getBuilder];

describe("account tools", () => {
  test("closari_get_positions: positions and claimable with display", async () => {
    const s = await connect(
      [{ method: "GET", path: `/v1/positions/${OWNER}`, body: env(POSITIONS) }],
      { tools, now: () => MARKET.haltTs - 1 },
    );
    const r = await s.client.callTool({
      name: "closari_get_positions",
      arguments: { account: OWNER.toLowerCase() },
    });
    expect(s.calls[0]?.url.pathname).toBe(`/v1/positions/${OWNER}`);
    expect(textOf(r).startsWith("1 open position; 25.00 USDG claimable now in 1 market.")).toBe(
      true,
    );
    const d = structured<{
      display: { positions: { shares: string }[]; claimable: { amount: string }[] };
    }>(r).display;
    expect(d.positions[0]?.shares).toBe("100");
    expect(d.claimable[0]?.amount).toBe("25.00 USDG");
    await s.close();
  });
  test("a position whose market waits for its result is named: it can be neither sold nor claimed", async () => {
    const s = await connect(
      [{ method: "GET", path: `/v1/positions/${OWNER}`, body: env(POSITIONS) }],
      { tools, now: () => MARKET.haltTs },
    );
    const r = await s.client.callTool({
      name: "closari_get_positions",
      arguments: { account: OWNER },
    });
    expect(
      textOf(r).startsWith(
        "1 open position (1 waits for its result and can be neither sold nor claimed until then); 25.00 USDG claimable now in 1 market.",
      ),
    ).toBe(true);
    const { display } = structured<{ display: { positions: { openForTrading: boolean }[] } }>(r);
    expect(display.positions[0]?.openForTrading).toBe(false);
    await s.close();
  });
  test("closari_get_account and closari_get_builder pass through", async () => {
    const B = getAddress("0x00000000000000000000000000000000000000bb"); // checksum form: the tool normalises the address
    const s = await connect(
      [
        { method: "GET", path: `/v1/accounts/${OWNER}`, body: env(ACCT) },
        { method: "GET", path: `/v1/builders/${B}`, body: env({ builder: B, accruals: [] }) },
      ],
      { tools },
    );
    const a = await s.client.callTool({
      name: "closari_get_account",
      arguments: { account: OWNER },
    });
    expect(structured<{ data: unknown }>(a).data).toEqual(ACCT);
    expect(
      (
        await s.client.callTool({
          name: "closari_get_builder",
          arguments: { address: B.toLowerCase() },
        })
      ).isError,
    ).toBeFalsy();
    await s.close();
  });
});
