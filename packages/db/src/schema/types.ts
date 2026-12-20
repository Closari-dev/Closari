import { customType } from "drizzle-orm/pg-core";
import { type Address, getAddress, type Hex } from "viem";
import { hexBytes } from "../bytes.ts";

/** 20-byte address as bytea; read back in EIP-55 form. */
export const address = customType<{ data: Address; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (v) => hexBytes(v, 20),
  fromDriver: (v) => getAddress(`0x${Buffer.from(v).toString("hex")}`),
});

/** Hashes and raw bytes as bytea; read back as lowercase 0x hex. */
export const hex = customType<{ data: Hex; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (v) => hexBytes(v),
  fromDriver: (v) => `0x${Buffer.from(v).toString("hex")}` as Hex,
});

const numeric = () =>
  customType<{ data: bigint; driverData: string }>({
    dataType: () => "numeric(78, 0)",
    toDriver: (v) => v.toString(),
    fromDriver: (v) => BigInt(v),
  });

/** Token amounts, shares and WAD values (spec §5: numeric(78,0)). */
export const uint = numeric();
/** Signed values: net paid, result at final, Chainlink answers. */
export const big = numeric();
