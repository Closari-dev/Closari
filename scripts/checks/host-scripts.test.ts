import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPostgresUrl } from "@closari/service";

// The host's shell scripts handle passwords, webhook URLs and keys. None of them may print one, or run a part of one as
// a command, whatever it is made of.
const ROOT = join(import.meta.dir, "..", "..");
const HOST = join(ROOT, "infra", "shared-host");
const dir = mkdtempSync(join(tmpdir(), "closari-host-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const unix = (p: string) => p.replaceAll("\\", "/");
const ran = join(dir, "ran");
/** Each part would show, run or end something if a shell or SQL read it. */
const HOSTILE = `s3cret'"; touch ${unix(ran)}; echo (x) $(touch ${unix(ran)}) \`touch ${unix(ran)}\` & # \\n %41 $HOME`;

async function sh(args: string[], env: Record<string, string> = {}, stdin = "") {
  const p = Bun.spawn(["bash", ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { out, err, code };
}

describe("with-env.sh: an env file is read, never run", () => {
  const WITH_ENV = unix(join(HOST, "with-env.sh"));
  const file = (text: string) => {
    const p = join(dir, `${crypto.randomUUID()}.env`);
    writeFileSync(p, text);
    return unix(p);
  };
  const show = [
    "bun",
    "-e",
    "console.log(JSON.stringify([process.env.A, process.env.B, process.env.C]))",
  ];

  test("a value arrives as it is written, and no part of it is run or printed", async () => {
    const r = await sh([WITH_ENV, file(`# a comment\n\nA=${HOSTILE}\r\nB=x=y=z\nC=`), ...show]);
    expect([r.err, r.code]).toEqual(["", 0]);
    expect(JSON.parse(r.out)).toEqual([HOSTILE, "x=y=z", ""]);
    expect(existsSync(ran)).toBe(false);
  });

  test("one pair of quotes around a value is left out, as systemd does", async () => {
    const r = await sh([WITH_ENV, file(`A="in two words"\nB='$HOME'\nC="`), ...show]);
    expect(JSON.parse(r.out)).toEqual(["in two words", "$HOME", '"']);
  });

  test.each(["s3cret (no name)", "MY KEY=s3cret", "1A=s3cret", "=s3cret"])(
    "a line that is no setting (%s) stops it: the line's number, not its text",
    async (line) => {
      const r = await sh([WITH_ENV, file(`A=1\n${line}\n`), "echo", "started"]);
      expect(r.code).toBe(1);
      expect(r.out).toBe("");
      expect(r.err).toContain("line 2 is not KEY=value");
      expect(r.err).not.toContain("s3cret");
    },
  );

  test("the command's exit code is passed on; a missing file or command says how it is used", async () => {
    expect((await sh([WITH_ENV, file("A=1"), "bash", "-c", "exit 7"])).code).toBe(7);
    expect((await sh([WITH_ENV, file("A=1")])).err).toContain("usage:");
    expect((await sh([WITH_ENV, unix(join(dir, "none.env")), "echo", "started"])).out).toBe("");
  });
});

describe("10-roles.sh: the passwords never enter the SQL text or an argument", () => {
  const ROLES = unix(join(ROOT, "infra", "postgres-init", "10-roles.sh"));
  // A psql that prints all it is given and fails, as the real one does with a line it cannot parse.
  const bin = join(dir, "bin");
  const psql = join(bin, "psql");
  const env = (over: Record<string, string> = {}) => ({
    PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
    POSTGRES_USER: "postgres",
    POSTGRES_DB: "closari",
    INDEXER_DB_PASSWORD: HOSTILE,
    API_DB_PASSWORD: `api-${HOSTILE}`,
    ...over,
  });

  test("whatever psql prints of its input holds none of them", async () => {
    await Bun.write(psql, '#!/bin/sh\necho "args: $*" >&2\ncat >&2\nexit 3\n');
    chmodSync(psql, 0o755);
    const r = await sh([ROLES], env());
    expect(r.code).toBe(3);
    expect(r.err).toContain("ALTER ROLE closari_indexer PASSWORD :'indexer_password'");
    expect(r.err).toContain("ALTER ROLE closari_api PASSWORD :'api_password'");
    expect(r.err).toContain("ALTER ROLE closari_api CONNECTION LIMIT 14;");
    expect(r.out + r.err).not.toContain("s3cret");
    expect(existsSync(ran)).toBe(false);
  });

  test("a password that is not set stops it by name", async () => {
    const r = await sh([ROLES], env({ API_DB_PASSWORD: "" }));
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("API_DB_PASSWORD");
    expect(r.out + r.err).not.toContain("s3cret");
  });
});

describe("deploy.sh", () => {
  const text = readFileSync(join(HOST, "deploy.sh"), "utf8");

  test("no package runs a script of its own on the host that mainnet shares", () => {
    const installs = text.split("\n").filter((l) => /\bbun (install|add|i)\b/.test(l));
    expect(installs).toEqual(["bun install --frozen-lockfile --ignore-scripts"]);
  });

  test("it writes a DATABASE_URL that the services accept, whatever the password", async () => {
    const fn = /^url_part\(\) \{[\s\S]*?^\}/m.exec(text)?.[0] ?? "";
    const f = join(dir, "x.password");
    for (const password of ["a/b?c#d@e:f%g", "o'n(e);", HOSTILE]) {
      writeFileSync(f, `${password}\n`);
      const r = await sh(["-c", `${fn}\nurl_part "${unix(f)}"`]);
      expect([r.err, r.code]).toEqual(["", 0]);
      const url = `postgres://closari_api:${r.out}@127.0.0.1:18632/closari`;
      expect(isPostgresUrl(url)).toBe(true);
      expect(decodeURIComponent(/closari_api:([^@]*)@/.exec(url)?.[1] ?? "")).toBe(password);
    }
  });

  test("the API stops before the migrations and starts after the new indexer; what did not run stays off", async () => {
    const from = text.indexOf("  ran=()");
    const to = text.indexOf('  echo "M5a files ready');
    expect(from > 0 && to > from).toBe(true);
    const block = text.slice(from, to);
    const run = (running: string, migrates = "true") =>
      sh([
        "-c",
        `set -euo pipefail
systemctl() { case " ${running} " in *" $5 "*) echo active ;; *) echo inactive ;; esac; }
sudo() { echo "$2 $3"; }
log() { :; }
with_env() { echo migrate; ${migrates}; }
REDEPLOY=0 BASE=/b
${block.replaceAll('"$REPO/infra/shared-host/with-env.sh"', "with_env")}
echo end`,
      ]);
    const both = await run("closari-api closari-indexer");
    expect(both.out.trim().split("\n")).toEqual([
      "stop closari-api",
      "stop closari-indexer",
      "migrate",
      "start closari-indexer",
      "start closari-api",
      "end",
    ]);
    expect((await run("")).out).toBe("migrate\nend\n");
    const failed = await run("closari-api", "false");
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("closari-api is stopped");
    expect(failed.out).not.toContain("start closari-api\n");
  });

  test("a profile that DeployLocal does not know stops it before anything changes", async () => {
    const at = text.indexOf("\ncase ${CLOSARI_LOCAL_PROFILE:-} in");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(text.indexOf("systemctl"));
    const check = text.slice(at, text.indexOf("\nesac", at) + 5);
    const run = (value: string) => sh(["-c", `CLOSARI_LOCAL_PROFILE=${value}${check}\necho on`]);
    for (const ok of ["", "launch"]) expect((await run(ok)).out).toBe("on\n");
    const r = await run("lunch");
    expect(r.code).toBe(1);
    expect(r.out).toContain("Nothing was changed");
  });

  test("no script and no README command runs an env file as shell code, or puts a password into SQL", () => {
    const readme = readFileSync(join(ROOT, "infra", "README.md"), "utf8");
    const production = join(HOST, "production");
    const scripts = readdirSync(production).filter((f) => f.endsWith(".sh"));
    expect(scripts).toContain("prepare-mainnet.sh");
    const mainnet = scripts.map((f) => readFileSync(join(production, f), "utf8"));
    for (const t of [text, readme, ...mainnet]) {
      expect(t).not.toMatch(/set -a/);
      expect(t).not.toMatch(/(^|[\s;(&`])(\.|source) +\S*\.env\b/m);
    }
    for (const t of [text, ...mainnet]) expect(t).not.toMatch(/PASSWORD '/);
  });
});

test("no script with pipefail cuts a command off: head, grep -q or sed q end early, and the broken pipe before them counts as a failure", () => {
  const cut =
    /[^|]\|\s*(?:head\b|grep\s+(?:-\S+\s+)*-(?:[a-zA-Z]*q|m)|sed\s+(?:-\S+\s+)*'?[0-9$/][^|]*q\b)/;
  expect(cut.test("age -d x | head -c 5")).toBe(true);
  expect(cut.test("x |\n  grep -qF y")).toBe(true);
  expect(cut.test("x | sed -n '5q'")).toBe(true);
  expect(cut.test("x | sed -n 1,5p")).toBe(false);
  expect(cut.test("[ -s x ] || grep -q y x")).toBe(false);
  const files = Bun.spawnSync(["git", "ls-files", "infra"], { cwd: ROOT })
    .stdout.toString()
    .split("\n")
    .filter((f) => f.endsWith(".sh"));
  const texts = files.map((f) => [f, readFileSync(join(ROOT, f), "utf8")] as const);
  const strict = texts.filter(([, t]) => /^set .*pipefail/m.test(t));
  expect(strict.length).toBeGreaterThan(10);
  for (const [f, t] of strict) {
    const code = t.replace(/^\s*#.*$/gm, "");
    expect([f, cut.exec(code)?.[0]]).toEqual([f, undefined]);
  }
});

test("the programs of the workspaces are executable: bun install makes them so, and git would call that a local change", () => {
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args], { cwd: ROOT })
      .stdout.toString()
      .trim()
      .split("\n");
  const programs = git("ls-files", "*package.json").flatMap((f) => {
    const { bin } = JSON.parse(readFileSync(join(ROOT, f), "utf8")) as {
      bin?: Record<string, string>;
    };
    return Object.values(bin ?? {}).map((b) => unix(join(f, "..", b)));
  });
  expect(programs).toContain("apps/mcp/src/stdio.ts");
  for (const line of git("ls-files", "-s", "--", ...programs)) expect(line).toStartWith("100755 ");
});
