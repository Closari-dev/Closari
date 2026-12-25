// Renders every public page as one build of the site and prints them as JSON: { route: html }. The build follows from the
// environment, as in Vite, so each build needs a process of its own (unit/launch-facts.test.tsx starts them).
import { renderToStaticMarkup } from "react-dom/server";

const g = globalThis as Record<string, unknown>;
g.location = new URL("http://localhost/");
g.matchMedia = () => ({ matches: false });
g.document = { documentElement: { dataset: {} } };

const { default: Editorial } = await import("../src/Editorial.jsx");
const { default: Gallery } = await import("../src/Gallery.jsx");
const { Header, Footer } = await import("../src/shared.jsx");
const { chapters, articles, faq, roadmap } = await import("../src/stories.js");

const routes = [
  ...["/markets", "/journal", "/protocol", "/docs", "/recovery", "/if-closari-stops"],
  ...["settlement", "fees", "access", "privacy", "terms"].map((d) => `/docs/${d}`),
  ...chapters.map((c) => c.href),
  ...articles.map((a) => `/journal/${a.slug}`),
];
const pages: Record<string, string> = {
  "/": renderToStaticMarkup(<Gallery />),
  header: renderToStaticMarkup(<Header route="/markets" desk={false} />),
  footer: renderToStaticMarkup(<Footer />),
  // The answers and the milestones open on a click: all of them, as they are.
  faq: faq.map(([q, a]) => `<p>${q}</p><p>${a}</p>`).join(""),
  roadmap: roadmap.map((m) => m.map((t) => `<p>${t}</p>`).join("")).join(""),
};
for (const r of routes) pages[r] = renderToStaticMarkup(<Editorial route={r} />);
console.log(JSON.stringify(pages));
