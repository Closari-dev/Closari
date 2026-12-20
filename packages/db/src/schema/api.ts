import {
  bigint,
  bigserial,
  date,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { address, hex, uint } from "./types.ts";

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const apiKeys = pgTable("api_keys", {
  keyHash: hex("key_hash").primaryKey(),
  keyPrefix: text("key_prefix").notNull(),
  createdAt: tz("created_at").notNull().defaultNow(),
  lastUsedDay: date("last_used_day", { mode: "string" }),
});

export const apiKeyLinks = pgTable(
  "api_key_links",
  {
    keyHash: hex("key_hash").primaryKey(),
    account: address("account").notNull(),
    signature: hex("signature").notNull(),
    issuedAt: tz("issued_at").notNull(),
    expiresAt: tz("expires_at").notNull(),
    createdAt: tz("created_at").notNull().defaultNow(),
  },
  (t) => [index("api_key_links_account").on(t.account)],
);

export const tradeIntents = pgTable(
  "trade_intents",
  {
    intentId: hex("intent_id").primaryKey(),
    owner: address("owner").notNull(),
    market: address("market").notNull(),
    mode: text("mode").notNull(),
    intent: jsonb("intent").$type<Record<string, string>>().notNull(),
    typedData: jsonb("typed_data").$type<Record<string, unknown>>(),
    expiresAt: tz("expires_at").notNull(),
    createdAt: tz("created_at").notNull().defaultNow(),
  },
  (t) => [index("trade_intents_expiry").on(t.expiresAt)],
);

export const relays = pgTable(
  "relays",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    intentId: hex("intent_id").notNull().unique(),
    account: address("account").notNull(),
    market: address("market").notNull(),
    mode: text("mode").notNull(),
    utcDay: date("utc_day", { mode: "string" }).notNull(),
    tx: hex("tx"),
    status: text("status").notNull(), // sent | mined | reverted | dropped
    gasUsed: bigint("gas_used", { mode: "number" }),
    feeWei: uint("fee_wei"),
    errorCode: text("error_code"),
    createdAt: tz("created_at").notNull().defaultNow(),
  },
  (t) => [index("relays_account_day").on(t.account, t.utcDay), index("relays_day").on(t.utcDay)],
);
