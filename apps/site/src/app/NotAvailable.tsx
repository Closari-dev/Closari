import { errorText } from "../live/api/client.ts";

export default function NotAvailable({ error }: { error: unknown }) {
  return (
    <main className="terminal live-unavailable">
      <h1>Live data unavailable</h1>
      <p>{errorText(error)}</p>
      <a className="bracket" href="/paper/nvda">
        <span>Use the paper terminal</span>
      </a>
    </main>
  );
}
