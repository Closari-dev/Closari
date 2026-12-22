import { type PointerEvent, useEffect, useId, useRef, useState } from "react";
import { PERIODS, type Period, type Point } from "../live/desk.ts";
import { etDateTime, etTime, etWeekday } from "../live/format.ts";

// Same geometry, classes and scrubbing as the paper Chart.jsx; the data are real trades.
const left = 6;
const top = 14;
const bottom = 24;
const FRACTIONS = [0, 0.25, 0.5, 0.75, 1] as const;

const clock = (ts: number) => etTime(ts).replace(" ET", "");
const sameDay = (a: number, b: number) => etDateTime(a).slice(0, 10) === etDateTime(b).slice(0, 10);
const pctText = (v: number) => `${(v * 100).toFixed(1)}`;

export default function LiveChart({
  label,
  points,
  current,
  period,
  onPeriod,
  from,
  to,
  status,
}: {
  label: string;
  /** The selected outcome's points, oldest first. */
  points: Point[];
  /** The live price of the outcome (0..1), shown when not scrubbing. */
  current: number | null;
  period: Period;
  onPeriod(p: Period): void;
  /** The requested window in seconds; the axis widens to fit the points. */
  from: number;
  to: number | null;
  status: "ok" | "loading" | "error";
}) {
  const id = useId().replaceAll(":", "");
  const svg = useRef<SVGSVGElement | null>(null);
  const [box, setBox] = useState({ width: 780, height: 220 });
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setBox({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // A new series or window resets the scrubber: a scrub position belongs to one series.
  const seriesKey = `${label}|${period}|${points.length}|${points[0]?.ts ?? 0}`;
  const [scrubbed, setScrubbed] = useState<{ key: string; i: number } | null>(null);
  const at = scrubbed?.key === seriesKey ? scrubbed.i : null;
  const setAt = (i: number | null) => setScrubbed(i === null ? null : { key: seriesKey, i });

  const W = Math.max(220, box.width);
  const H = Math.max(125, box.height);
  const right = W < 400 ? 39 : 48;
  const n = points.length;
  const values = points.map((p) => p.value);
  const loPoint = n ? Math.min(...values) : 0;
  const hiPoint = n ? Math.max(...values) : 1;
  const lo = n ? Math.max(0, Math.floor((loPoint - 0.018) * 20) / 20) : 0;
  const hi = n ? Math.min(1, Math.ceil((hiPoint + 0.018) * 20) / 20) : 1;
  const span = hi - lo || 1;

  const firstTs = points[0]?.ts ?? from;
  const lastTs = points[n - 1]?.ts ?? to ?? from;
  const t0 = Math.min(from, firstTs);
  let t1 = Math.max(to ?? lastTs, lastTs);
  if (t1 <= t0) t1 = t0 + 60;
  // A market trades from one close to the next open, over a weekend too: the axis names the day.
  const stamp = (ts: number) => (sameDay(t0, t1) ? clock(ts) : `${etWeekday(ts)} ${clock(ts)}`);
  const ticks = sameDay(t0, t1) || W >= 420 ? FRACTIONS : ([0, 0.5, 1] as const);
  const x = (ts: number) => left + ((ts - t0) / (t1 - t0)) * (W - left - right);
  const y = (v: number) => top + ((hi - v) / span) * (H - top - bottom);
  const line = points
    .map((p, i) => `${i ? "L" : "M"}${x(p.ts).toFixed(2)} ${y(p.value).toFixed(2)}`)
    .join(" ");

  const active = at === null ? n - 1 : Math.min(at, n - 1);
  const isScrub = at !== null && n > 0;
  const activePoint = points[active] ?? null;
  const shown = isScrub ? (activePoint?.value ?? null) : (current ?? activePoint?.value ?? null);

  function scrub(e: PointerEvent<SVGSVGElement>) {
    const el = svg.current;
    if (!el || n === 0) return;
    const r = el.getBoundingClientRect();
    const v = ((e.clientX - r.left) / r.width) * W;
    const ts = t0 + ((v - left) / (W - left - right)) * (t1 - t0);
    let best = 0;
    for (let i = 1; i < n; i++) {
      const p = points[i] as Point;
      const b = points[best] as Point;
      if (Math.abs(p.ts - ts) < Math.abs(b.ts - ts)) best = i;
    }
    setAt(best);
  }

  const valueText =
    activePoint === null
      ? "No trades yet"
      : `${stamp(activePoint.ts)} Eastern, ${pctText(activePoint.value)} percent`;

  return (
    <div className="prob-chart">
      <div className="chart-toolbar">
        <div>
          <p className="eyebrow">{label} · Implied chance</p>
          <div className="big-chance">
            {shown === null ? "—" : pctText(shown)}
            <span>%</span>
            <small>{isScrub && activePoint ? `${stamp(activePoint.ts)} ET` : "Latest price"}</small>
          </div>
        </div>
        <div className="periods" role="toolbar" aria-label="Chart interval">
          {PERIODS.map((v) => (
            <button type="button" key={v} aria-pressed={period === v} onClick={() => onPeriod(v)}>
              {v}
            </button>
          ))}
        </div>
      </div>
      <svg
        ref={svg}
        className="plot"
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: the paper chart's SVG slider, kept as is
        role="slider"
        aria-label="Explore the price history"
        tabIndex={0}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, n - 1)}
        aria-valuenow={Math.max(0, active)}
        aria-valuetext={valueText}
        onPointerMove={scrub}
        onPointerDown={scrub}
        onPointerLeave={() => setAt(null)}
        onBlur={() => setAt(null)}
        onKeyDown={(e) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End", "Escape"].includes(e.key)) return;
          e.preventDefault();
          if (n === 0) return;
          setAt(
            e.key === "Escape"
              ? null
              : e.key === "Home"
                ? 0
                : e.key === "End"
                  ? n - 1
                  : Math.max(0, Math.min(n - 1, active + (e.key === "ArrowLeft" ? -1 : 1))),
          );
        }}
      >
        <title>Price history</title>
        <defs>
          <linearGradient id={`${id}-ink`} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop stopColor="var(--lavender)" offset="0%" />
            <stop stopColor="var(--chart)" offset="68%" />
          </linearGradient>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="var(--chart)" stopOpacity=".24" />
            <stop offset="1" stopColor="var(--chart)" stopOpacity=".00" />
          </linearGradient>
        </defs>
        {FRACTIONS.map((fraction) => {
          const val = lo + (hi - lo) * fraction;
          return (
            <g key={fraction}>
              <line x1={left} x2={W - right + 3} y1={y(val)} y2={y(val)} className="grid-line" />
              <text x={W - right + 8} y={y(val) + 4}>
                {Number((val * 100).toFixed(1))}%
              </text>
            </g>
          );
        })}
        {n > 0 && activePoint && (
          <>
            <path
              d={`${line} L${x(lastTs)} ${H - bottom} L${x(firstTs)} ${H - bottom} Z`}
              fill={`url(#${id})`}
            />
            <path
              d={line}
              stroke={`url(#${id}-ink)`}
              strokeWidth="2.45"
              fill="none"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
            {isScrub && (
              <line
                x1={x(activePoint.ts)}
                x2={x(activePoint.ts)}
                y1={top}
                y2={H - bottom}
                stroke="#a5a5a8"
                strokeDasharray="3 4"
              />
            )}
            <circle
              cx={x(activePoint.ts)}
              cy={y(activePoint.value)}
              r="7.5"
              fill="var(--chart)"
              opacity=".16"
            />
            <circle cx={x(activePoint.ts)} cy={y(activePoint.value)} r="3" fill="var(--chart)" />
          </>
        )}
        {n === 0 && (
          <text
            className="live-plot-empty"
            x={left + (W - left - right) / 2}
            y={top + (H - top - bottom) / 2}
            textAnchor="middle"
          >
            {status === "loading"
              ? "Loading…"
              : status === "error"
                ? "History unavailable"
                : "No trades yet"}
          </text>
        )}
        {ticks.map((v) => (
          <text
            key={v}
            x={left + (W - left - right) * v}
            y={H - 3}
            textAnchor={v === 0 ? "start" : v === 1 ? "end" : "middle"}
          >
            {stamp(Math.round(t0 + (t1 - t0) * v))}
          </text>
        ))}
      </svg>
      <p className="chart-caption">
        <span>Trades from the Closari API · ET</span>
        {n > 0 && (
          <span className="plot-range">
            Low {pctText(loPoint)}% <i /> High {pctText(hiPoint)}%
          </span>
        )}
      </p>
    </div>
  );
}
