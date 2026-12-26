// While a stock's day has no result, the factory lists no next day for any stock (/v1/status, `listingWaits`). Whoever looks at
// the markets then finds none to trade, and this says why and until when.
import type { Status } from "../live/api/types.ts";
import { etDateTime } from "../live/format.ts";
import { useLive } from "./context.ts";

type Wait = NonNullable<Status["listingWaits"]>["for"][number];

/** The pages that show markets, or the state of the service. */
export const showsListingNotice = (path: string): boolean =>
  /^\/(markets|terminal|status)(\/|$)/.test(path);

export const waitText = (w: Pick<Wait, "ticker" | "date" | "voidFrom">): string =>
  `${w.ticker ?? "A stock"} has no result yet for ${w.date}. From ${etDateTime(w.voidFrom)} on, anybody can void that day if it still has none.`;

export default function ListingNotice({ path }: { path: string }) {
  const { status } = useLive();
  const waits = status?.listingWaits?.for ?? [];
  if (waits.length === 0 || !showsListingNotice(path)) return null;
  return (
    <section className="live-banner live-waits" aria-label="Listing" role="status">
      <p className="live-flag">Notice · Next markets</p>
      {waits.map((w) => (
        <p key={`${w.token}:${w.date}`}>{waitText(w)}</p>
      ))}
      <p>The next day’s markets, of every stock, open after that.</p>
    </section>
  );
}
