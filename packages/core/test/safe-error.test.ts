import { describe, expect, test } from "bun:test";
import { errorTexts, safeErrorText } from "../src/safe-error.ts";

describe("safeErrorText on a node's own text", () => {
  const url = "https://rpc.example.invalid/v2/k3yS3cr3tValue";

  test("a long text is cut", () => {
    const text = safeErrorText({ shortMessage: `Internal error: ${"page ".repeat(20_000)}` });
    expect(text).toStartWith("Internal error: page ");
    expect(text).toEndWith("…");
    expect(text.length).toBeLessThanOrEqual(301);
    expect(safeErrorText({ shortMessage: "y ".repeat(150) })).toBe("y ".repeat(150));
  });

  test("a URL is blanked wherever the cut falls", () => {
    for (let before = 0; before <= 320; before++) {
      const text = safeErrorText({ shortMessage: `${"-".repeat(before)} ${url} and more` });
      expect(text).not.toContain("k3y");
      expect(text).not.toContain("example");
    }
  });

  test("a long run of letters costs no time: the keeper settles between two of these", () => {
    const at = performance.now();
    safeErrorText({ shortMessage: `bad data 0x${"ab".repeat(30_000)}` });
    expect(performance.now() - at).toBeLessThan(1_000);
  }, 5_000);
});

describe("the parts of a service's own URLs", () => {
  const KEY = "Zk3yS3cr3t_Value-42";
  // A list of its own: the one of the process holds whatever other test files' settings put there.
  const { hideUrl, safeErrorText } = errorTexts();
  hideUrl(`https://eth-node.own.invalid:8443/v2/${KEY}?token=T0ken%2FS3cret`);
  hideUrl("https://bob:Passw0rd9@hooks.own.invalid/services/T000AAA/B000BBBB");
  hideUrl("postgres://closari_api:pg%2FS3cret@127.0.0.1:5432/closari");
  const said = (text: string) => safeErrorText({ shortMessage: text });

  test.each([
    ["host and path without a scheme", `cannot reach eth-node.own.invalid:8443/v2/${KEY}`],
    ["an escaped URL", `{"url":"https:\\/\\/eth-node.own.invalid\\/v2\\/${KEY}"}`],
    ["the path alone", `POST /v2/${KEY} 404`],
    ["an escaped path", `POST \\/v2\\/${KEY} 404`],
    ["the key alone", `invalid api key: ${KEY}`],
    ["the host alone, in capitals", "getaddrinfo ENOTFOUND ETH-NODE.OWN.INVALID"],
    ["a query value, as written and decoded", "token T0ken%2FS3cret or T0ken/S3cret is unknown"],
    ["a login", "user bob:Passw0rd9 refused by hooks.own.invalid"],
    ["a webhook's path", "no service at /services/T000AAA/B000BBBB"],
    ["a database password, as written and decoded", "password pg%2FS3cret, pg/S3cret"],
  ])("%s: blanked", (_, text) => {
    const got = said(text);
    expect(got).toContain("<hidden>");
    expect(got).not.toMatch(/own\.invalid|k3yS3|S3cret|Passw0rd|B000|T000AAA/i);
  });

  test("wherever the cut falls, no start of a key is left", () => {
    for (let before = 250; before <= 310; before++)
      expect(said(`${"-".repeat(before)}${KEY}`)).not.toContain("Zk3");
  });

  test("ordinary words stay: a database's roles and names, short path parts, a local address", () => {
    hideUrl("http://127.0.0.1:18545");
    hideUrl("http://localhost:18545/rpc");
    const text = 'role "closari_api" at 127.0.0.1:18545, localhost, v2, rpc, database closari';
    expect(said(text)).toBe(text);
  });

  test("a local address stays readable whatever was registered, a setting that does not parse too", () => {
    const own = errorTexts();
    for (const url of [
      "http://127.0.0.1:18545",
      "http//127.0.0.1:18545/v2/An0therS3cretKey",
      "http//localhost:18545/An0therS3cretKey",
      "http//[::1]:18545/An0therS3cretKey",
      "postgres://closari:Br0kenS3cret/b@127.0.0.1:port/closari",
      "https://rpc.own3.invalid/127.0.0.1?at=localhost",
    ])
      own.hideUrl(url);
    const at = (text: string) => own.safeErrorText({ shortMessage: text });
    const local = "connect to 127.0.0.1:18545, 127.0.0.1, localhost:18545, localhost, [::1]:18545";
    expect(at(local)).toBe(local);
    expect(at("An0therS3cretKey Br0kenS3cret rpc.own3.invalid")).toBe("<hidden> <hidden> <hidden>");
  });

  test("each list is its own; the services share the one of the process", () => {
    errorTexts().hideUrl("https://rpc.own4.invalid/");
    const text = "no answer from rpc.own4.invalid";
    expect(errorTexts().safeErrorText({ shortMessage: text })).toBe(text);
    expect(safeErrorText({ shortMessage: text })).toBe(text);
  });

  test("a setting that is no URL hides its long parts, and never the scheme that a whole URL is known by", () => {
    hideUrl("https//typo.own2.invalid/v2/An0therS3cretKey");
    hideUrl("postgres://closari:Br0kenS3cret/b@127.0.0.1:port/closari");
    expect(said("cannot parse https//typo.own2.invalid/v2/An0therS3cretKey")).not.toMatch(
      /own2|An0ther/,
    );
    expect(said("no such login: Br0kenS3cret")).not.toContain("Br0ken");
    expect(said("bad postgres://somebody:else@h/x here")).toBe("bad <url> here");
  });

  test("a text that holds none of them costs no time, however long it is", () => {
    const at = performance.now();
    said("eth-node ".repeat(200_000));
    expect(performance.now() - at).toBeLessThan(500);
  });
});
