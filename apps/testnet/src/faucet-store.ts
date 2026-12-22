// Who got test money today. Kept in a small file, so a restart does not open the day again. The file holds keyed
// hashes, never an address or an IP.
import { createHmac } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { safeErrorText } from "@closari/service";

const DAY_MS = 86_400_000;

type Saved = { chain: string; day: number; paid: number; ids: string[] };

export class FaucetStore {
  private day: number;
  private paid = 0;
  private ids = new Set<string>();

  constructor(
    private readonly o: {
      /** Absent: memory only. */
      file?: string;
      /** Key of the hashes in the file. */
      secret: string;
      /** The chain's block 0: a new test chain starts a new list. */
      chain: string;
      dailyMax: number;
      now: () => number;
      onUnreadable?: (error: string) => void;
    },
  ) {
    this.day = this.today();
    this.load();
  }

  status(address: string, client: string): "open" | "already" | "full" {
    this.roll();
    if (this.keys(address, client).some((k) => this.ids.has(k))) return "already";
    return this.paid >= this.o.dailyMax ? "full" : "open";
  }

  /** Written before the payment: when the file cannot be written, nothing is paid. */
  claim(address: string, client: string): void {
    this.roll();
    for (const k of this.keys(address, client)) this.ids.add(k);
    this.paid += 1;
    try {
      this.save();
    } catch (e) {
      this.undo(address, client);
      throw e;
    }
  }

  /** The payment did not happen. */
  release(address: string, client: string): void {
    this.undo(address, client);
    this.save();
  }

  /** Seconds until the next day (UTC). */
  untilTomorrow(): number {
    return Math.max(1, Math.ceil(((this.today() + 1) * DAY_MS - this.o.now()) / 1_000));
  }

  private undo(address: string, client: string): void {
    for (const k of this.keys(address, client)) this.ids.delete(k);
    this.paid = Math.max(0, this.paid - 1);
  }

  private today(): number {
    return Math.floor(this.o.now() / DAY_MS);
  }

  private roll(): void {
    const d = this.today();
    if (d === this.day) return;
    this.day = d;
    this.paid = 0;
    this.ids = new Set();
  }

  private keys(address: string, client: string): [string, string] {
    const h = (s: string) =>
      createHmac("sha256", this.o.secret).update(s).digest("hex").slice(0, 32);
    return [h(`address:${address.toLowerCase()}`), h(`client:${client}`)];
  }

  private load(): void {
    if (!this.o.file) return;
    let s: Saved;
    try {
      s = JSON.parse(readFileSync(this.o.file, "utf8")) as Saved;
      if (!Array.isArray(s.ids) || !Number.isInteger(s.paid) || !Number.isInteger(s.day))
        throw new Error("shape");
    } catch (e) {
      if ((e as { code?: unknown }).code !== "ENOENT") this.o.onUnreadable?.(safeErrorText(e));
      return;
    }
    if (s.chain !== this.o.chain || s.day !== this.day) return;
    this.paid = s.paid;
    this.ids = new Set(s.ids);
  }

  private save(): void {
    if (!this.o.file) return;
    const s: Saved = { chain: this.o.chain, day: this.day, paid: this.paid, ids: [...this.ids] };
    const next = `${this.o.file}.next`;
    writeFileSync(next, JSON.stringify(s), { mode: 0o600 });
    renameSync(next, this.o.file);
  }
}
