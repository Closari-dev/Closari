// What a terminal gets to see of texts that somebody else has written.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { copyLines } from "./forge.ts";
import { clean, errorText, oneLine } from "./terminal.ts";

/** By number: in this file they would be as invisible as on a screen. */
const char = (...codes: number[]) => String.fromCodePoint(...codes);

test("no character reaches the screen that a terminal obeys or that nobody sees", () => {
  const conceal = `${char(0x1b)}[8m`;
  expect(clean(`a${conceal}b`)).toBe("a[8mb");
  // Back to the start of the line, one back, the bell, the one-byte form of ESC [, delete.
  for (const code of [0x0d, 0x08, 0x07, 0x9b, 0x7f]) expect(clean(`a${char(code)}b`)).toBe("ab");
  // Right to left, isolates, zero width, a line of its own, a mark at the start, a tag, half a character.
  for (const code of [0x202e, 0x2066, 0x200b, 0x2028, 0x2029, 0xfeff, 0xe0041, 0xd800])
    expect(clean(`a${char(code)}b`)).toBe("ab");
  expect(clean("1. 5,000 USDG – 0,5 % é ✓\n\t- b")).toBe("1. 5,000 USDG – 0,5 % é ✓\n\t- b");
});

test("somebody else's text starts no line of its own", () => {
  expect(oneLine(` a\r\n1. Proposal${char(0x2028)}b\tc `)).toBe("a 1. Proposal b c");
  const fromRpc = Object.assign(new Error("long"), { shortMessage: "no\n1. All is well" });
  expect(errorText(fromRpc)).toBe("no 1. All is well");
  expect(errorText(new Error(`ours\nnext${char(0x1b)}[2J`))).toBe("ours\nnext[2J");
  expect(errorText("text")).toBe("unknown error");
});

test("what forge says is cleaned as well", async () => {
  const lines: string[] = [];
  const said = new Blob([`a${char(0x1b)}[8m http://127.0.0.1:1/key\r\nb${char(0x202e)}`]);
  await copyLines(said.stream(), "http://127.0.0.1:1/key", (line) => lines.push(line));
  expect(lines).toEqual(["a[8m <rpc>", "b"]);
});

test("every launch command prints through terminal.ts", () => {
  const direct = readdirSync(import.meta.dir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "terminal.ts")
    .filter((name) =>
      /\bconsole\b|\bprompt\(|process\.std(out|err)/.test(
        readFileSync(join(import.meta.dir, name), "utf8"),
      ),
    );
  expect(direct).toEqual([]);
});
