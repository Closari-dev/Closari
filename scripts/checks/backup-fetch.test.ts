// fetch.ps1 in the Windows PowerShell that it is for, so on Windows only. fetch.sh and the host's side: infra/backup/test.sh. The ssh here
// is a stand-in that starts the real serve.sh, as sshd does for a key that is tied to it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const windows = test.skipIf(process.platform !== "win32");
const BACKUP = resolve(import.meta.dir, "../../infra/backup");
const unix = (p: string) => p.replaceAll("\\", "/");
// Every byte, and the pairs that a text conversion would change.
const BYTES = Buffer.concat([
  Buffer.from("age-encryption.org/v1\n"),
  Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7) % 256)),
  Buffer.from([0xff, 0xfe, 0x0d, 0x0a, 0x0a, 0x0d, 0x1a, 0x00]),
]);
const NAMES = [
  "closari-nightly-20261227T023000Z.dump.age",
  "closari-weekly-20261227T043000Z.dump.age",
];
let dir: string;
const at = (...p: string[]) => join(dir, ...p);

beforeAll(() => {
  // A space in the path, as in many user names.
  dir = mkdtempSync(join(tmpdir(), "closari fetch "));
  for (const d of ["here", "state"]) mkdirSync(at(d));
  for (const n of NAMES) {
    writeFileSync(at("here", n), BYTES);
    writeFileSync(
      at("here", `${n}.sha256`),
      new Bun.CryptoHasher("sha256").update(BYTES).digest("hex"),
    );
  }
  writeFileSync(
    at("ssh.sh"),
    `export SSH_ORIGINAL_COMMAND="\${!#}" CLOSARI_BACKUPS="${unix(at("here"))}" CLOSARI_FETCH_STATE="${unix(at("state"))}"
echo "$*" >>"${unix(at("asked"))}"
if [ -e "${unix(at("lies"))}" ]; then cat "${unix(at("lies"))}"; exit 0; fi
exec bash "${unix(join(BACKUP, "serve.sh"))}"\n`,
  );
  writeFileSync(at("ssh.cmd"), `@"${Bun.which("bash")}" "${unix(at("ssh.sh"))}" %*\r\n`);
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const fetchNow = () => {
  const r = Bun.spawnSync([
    "powershell.exe",
    "-NoProfile",
    "-ExecutionPolicy",
    "RemoteSigned",
    "-File",
    join(BACKUP, "fetch.ps1"),
    "-From",
    "closari-fetch@host",
    "-To",
    at("mine"),
    "-Key",
    at("key"),
    "-Ssh",
    at("ssh.cmd"),
  ]);
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
};
const mine = () => readdirSync(at("mine")).sort();

windows(
  "the files arrive byte for byte, once, and the host is told",
  () => {
    const r = fetchNow();
    expect([r.code, r.out]).toEqual([
      0,
      expect.stringContaining("2 new; everything up to closari-weekly"),
    ]);
    expect(mine()).toEqual(NAMES);
    for (const n of NAMES) expect(readFileSync(at("mine", n)).equals(BYTES)).toBe(true);
    expect(readFileSync(at("state", "last-fetch"), "utf8")).toContain(NAMES[1] ?? "?");
    writeFileSync(at("asked"), "");
    expect(fetchNow().out).toContain("0 new");
    expect(readFileSync(at("asked"), "utf8")).not.toContain("get ");
  },
  60_000,
);

windows(
  "a file that has changed there is not kept, one that has changed here is named",
  () => {
    const extra = "closari-nightly-20261228T023000Z.dump.age";
    writeFileSync(at("here", extra), "damaged");
    writeFileSync(at("here", `${extra}.sha256`), "a".repeat(64));
    const r = fetchNow();
    expect([r.code, r.out]).toEqual([1, expect.stringContaining(`${extra} did not arrive whole`)]);
    expect(mine()).toEqual(NAMES);
    rmSync(at("here", extra));
    writeFileSync(at("mine", NAMES[0] ?? "?"), "changed");
    const s = fetchNow();
    expect([s.code, s.out]).toEqual([1, expect.stringContaining("DIFFERENT")]);
    expect(readFileSync(at("mine", NAMES[0] ?? "?"), "utf8")).toBe("changed");
  },
  60_000,
);

windows(
  "a host that lists another name writes nothing",
  () => {
    writeFileSync(at("lies"), `5 ${"a".repeat(64)} ..\\..\\evil.dump.age\n`);
    const r = fetchNow();
    expect([r.code, r.out]).toEqual([1, expect.stringContaining("no backup")]);
    expect(mine()).toEqual(NAMES);
    rmSync(at("lies"));
  },
  60_000,
);
