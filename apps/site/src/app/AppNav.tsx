import { usePath } from "./hooks.ts";

const LINKS: readonly [string, string, RegExp][] = [
  ["Terminal", "/terminal/nvda", /^\/terminal(\/|$)/],
  ["Portfolio", "/portfolio", /^\/portfolio(\/|$)/],
  ["Pool", "/pool", /^\/pool(\/|$)/],
  ["Staking", "/staking", /^\/staking(\/|$)/],
  ["Settlements", "/settlements", /^\/settlements(\/|$)/],
  ["Status", "/status", /^\/status(\/|$)/],
  ["Stats", "/stats", /^\/stats(\/|$)/],
];

export default function AppNav() {
  const path = usePath();
  return (
    <nav className="live-app-nav" aria-label="App">
      {LINKS.map(([name, href, match]) => (
        <a key={name} href={href} aria-current={match.test(path) ? "page" : undefined}>
          {name}
        </a>
      ))}
    </nav>
  );
}
