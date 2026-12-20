import React, { Suspense, lazy, useEffect } from "react";
import { createRoot } from "react-dom/client";
import "./base.css";
import { Header, useRoute, Footer } from "./shared";
import Gallery from "./Gallery";
import Terminal from "./Terminal";
import Editorial from "./Editorial";
import { chapters } from "./stories";
import { siteConfig } from "./live/env.ts";
import "./edition.css";
import "./desk.css";
import "./chapter-reading.css";
// Live builds only. The env read folds to undefined in a paper build, so the app chunks below are
// not even emitted there.
const live =
  import.meta.env.VITE_CLOSARI_API_URL && siteConfig.mode === "live"
    ? siteConfig
    : null;
const LiveRoot = live ? lazy(() => import("./app/LiveRoot.tsx")) : null;
const LiveRoutes = live ? lazy(() => import("./app/LiveRoutes.tsx")) : null;
const HeaderExtras = live ? lazy(() => import("./app/HeaderExtras.tsx")) : null;
// Same pattern as LIVE_PATH in app/LiveRoutes.tsx, kept here so paper builds never import it.
const APP_PATH = /^\/(terminal|portfolio|pool|staking|settlements|status|stats)(\/|$)/;
// Same pattern as the theme script in index.html.
const DESK_THEME =
  /^\/(terminal|paper|portfolio|pool|staking|settlements|status|stats)(?:\/|$)/;
function App() {
  const route = useRoute(),
    path = route.split(/[?#]/)[0],
    home = path === "/",
    paper = /^\/paper(\/|$)/.test(path),
    app = !!live && APP_PATH.test(path),
    desk = path.startsWith("/terminal") || paper || app;
  const View = desk ? Terminal : Editorial;
  const previousPath = React.useRef(null);
  useEffect(() => {
    const segment = path
      .split("/")
      .filter(Boolean)
      .at(app ? 0 : -1)
      ?.replaceAll("-", " ")
      .replace(/^./, (s) => s.toUpperCase());
    const title =
      chapters.find((c) => c.href === path)?.name ||
      (app ? segment : desk ? "Paper terminal" : segment);
    document.title = import.meta.env.DEV
      ? "LIVE preview"
      : home
        ? "Closari · Stock-close markets"
        : title + " · Closari";
    const target = location.hash
      ? document.getElementById(location.hash.slice(1))
      : null;
    if (target) requestAnimationFrame(() => target.scrollIntoView());
    else if (!desk || previousPath.current !== path) window.scrollTo(0, 0);
    previousPath.current = path;
  }, [route]);
  let body;
  if (home) body = <Gallery />;
  else if (live && paper)
    body = <Terminal route={route.replace(/^\/paper/, "/terminal")} />;
  else if (app)
    body = (
      <Suspense
        fallback={
          <main className="terminal live-loading">
            <p className="ledger-empty">Loading…</p>
          </main>
        }
      >
        <LiveRoutes route={route} />
      </Suspense>
    );
  else body = <View route={route} />;
  const tree = (
    <>
      <Header
        route={route}
        desk={DESK_THEME.test(path)}
        extra={
          live && desk ? (
            <Suspense fallback={null}>
              <HeaderExtras />
            </Suspense>
          ) : null
        }
      />
      {body}
      {!home && !desk && <Footer />}
    </>
  );
  if (!live) return tree;
  return (
    <Suspense fallback={null}>
      <LiveRoot cfg={live}>{tree}</LiveRoot>
    </Suspense>
  );
}
createRoot(document.getElementById("root")).render(<App />);
