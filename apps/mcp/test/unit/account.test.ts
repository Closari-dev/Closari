import { describe, expect, test } from "bun:test";
import { getAddress } from "viem";
import { getAccount, getBuilder, getPositions } from "../../src/tools/account.ts";
import { OWNER, POSITIONS } from "../fixtures.ts";
import { connect, env, structured, textOf } from "../support.ts";

const tools = [getPositions, getAccount, getBuilder];

describe("account tools", () => {
  test("closari_get_positions: positions and claimable with display", async () => {
    const s = await connect(
      [{ method: "GET", path: `/v1/positions/${OWNER}`, body: env(POSITIONS) }],
      { tools },
    );
    const r = await s.client.callTool({
      name: "closari_get_positions",
      arguments: { account: OWNER.toLowerCase() },
    });
    expect(s.calls[0]?.url.pathname).toBe(`/v1/positions/${OWNER}`);
    expect(textOf(r).startsWith("1 open positions; 25.00 USDG claimable now in 1 markets.")).toBe(
      true,
    );
    const d = structured<{
      display: { positions: { shares: string }[]; claimable: { amount: string }[] };
    }>(r).display;
    expect(d.positions[0]?.shares).toBe("100");
    expect(d.claimable[0]?.amount).toBe("25.00 USDG");
    await s.close();
  });
  test("closari_get_account and closari_get_builder pass through", async () => {
    const B = getAddress("0x00000000000000000000000000000000000000bb"); // checksum form: the tool normalises the address
    const s = await connect(
      [
        { method: "GET", path: `/v1/accounts/${OWNER}`, body: env({ account: OWNER, pnl: [] }) },
        { method: "GET", path: `/v1/builders/${B}`, body: env({ builder: B, accruals: [] }) },
      ],
      { tools },
    );
    const a = await s.client.callTool({
      name: "closari_get_account",
      arguments: { account: OWNER },
    });
    expect(structured<{ data: unknown }>(a).data).toEqual({ account: OWNER, pnl: [] });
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
