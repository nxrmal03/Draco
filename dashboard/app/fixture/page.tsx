export const dynamic = "force-dynamic";
type Params = Record<string, string | undefined>;

const time = (d: Date) =>
  d.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  }) + " IST";

const fmt = (x: unknown) =>
  x == null
    ? "Unavailable"
    : Number(x).toLocaleString("en-IN", { maximumFractionDigits: 4 });

const DAILY_RUNS = [
  { day: "2024-12-02", status: "success", match_count: 3, completed_at: new Date("2024-12-02T05:00:00.000Z"), missing: "none", last: "2024-12-02", snapshot: "2024-12-01", eligible_count: 148, unmapped_count: 2 },
  { day: "2024-11-29", status: "success", match_count: 1, completed_at: new Date("2024-11-29T05:00:00.000Z"), missing: "none", last: "2024-11-29", snapshot: "2024-11-28", eligible_count: 150, unmapped_count: 0 },
];

const WEEKLY_RUNS = [
  { day: "2024-11-25", status: "success", match_count: 5, completed_at: new Date("2024-11-29T05:00:00.000Z"), missing: "none", last: "2024-11-29", snapshot: "2024-11-25", eligible_count: 150, unmapped_count: 0 },
  { day: "2024-11-18", status: "success", match_count: 2, completed_at: new Date("2024-11-22T05:00:00.000Z"), missing: "none", last: "2024-11-22", snapshot: "2024-11-18", eligible_count: 149, unmapped_count: 1 },
];

const DAILY_SIGNALS = [
  { symbol: "RELIANCE", instrument_type: "STOCK", previous_close: "2448.50", previous_fib: "2460.00", close: "2481.75", fib: "2455.00", pct: "1.09" },
  { symbol: "INFY",     instrument_type: "STOCK", previous_close: "1918.30", previous_fib: "1950.00", close: "1976.40", fib: "1945.00", pct: "1.61" },
  { symbol: "NIFTY",    instrument_type: "INDEX", previous_close: "24498.00", previous_fib: "24600.00", close: "24752.15", fib: "24580.00", pct: "0.70" },
];

const WEEKLY_SIGNALS = [
  { symbol: "HDFCBANK",  instrument_type: "STOCK", previous_close: "1738.00", previous_fib: "1750.00", close: "1778.60", fib: "1748.00", pct: "1.75" },
  { symbol: "ICICIBANK", instrument_type: "STOCK", previous_close: "1270.00", previous_fib: "1285.00", close: "1298.40", fib: "1282.00", pct: "1.28" },
  { symbol: "TCS",       instrument_type: "STOCK", previous_close: "4198.00", previous_fib: "4220.00", close: "4253.75", fib: "4215.00", pct: "0.92" },
  { symbol: "WIPRO",     instrument_type: "STOCK", previous_close: "571.00",  previous_fib: "578.00",  close: "585.30",  fib: "576.00",  pct: "1.61" },
  { symbol: "NIFTY",     instrument_type: "INDEX", previous_close: "24350.00", previous_fib: "24500.00", close: "24752.15", fib: "24490.00", pct: "1.07" },
];

export default async function FixturePage({ searchParams }: { searchParams: Promise<Params> }) {
  const p = await searchParams;
  const view = ["Daily", "Weekly", "History"].includes(p.view || "") ? p.view : "Overview";
  const frames = view === "Daily" || view === "Weekly" ? [view as "Daily" | "Weekly"] : (["Daily", "Weekly"] as const);

  const nav = (
    <nav className="view-nav">
      {["Overview", "Daily", "Weekly", "History"].map((v) => (
        <a aria-current={v === view ? "page" : undefined} key={v} href={"/screener/fixture?view=" + v}>{v}</a>
      ))}
    </nav>
  );

  const panels = frames.map((frame) => {
    const history = frame === "Daily" ? DAILY_RUNS : WEEKLY_RUNS;
    if (view === "History")
      return (
        <section key={frame}>
          <h2>{frame} scan history</h2>
          {history.map((r) => (
            <details key={r.day} className="hist-entry">
              <summary>
                <div className="run-head">
                  <span>{r.day}</span>
                  <span className={`status-badge ${r.status}`}>{r.match_count ?? "—"} signals</span>
                </div>
              </summary>
              <p className="meta">{time(r.completed_at)} · Eligible {r.eligible_count} · Unmapped {r.unmapped_count}</p>
              <p className="meta">Incomplete history: {r.missing || "none"}</p>
            </details>
          ))}
        </section>
      );

    const day = (view === "Overview" ? undefined : p.date) || history[0]?.day;
    const run = history.find((r) => r.day === day) || history[0];
    const success = history.find((r) => r.status === "success");
    const allRows = frame === "Daily" ? DAILY_SIGNALS : WEEKLY_SIGNALS;
    const filtered = allRows.filter(
      (r) =>
        r.symbol.includes((p.q || "").toUpperCase()) &&
        (!p.type || r.instrument_type === p.type),
    );
    if (p.sort === "pct") filtered.sort((a, b) => Number(b.pct) - Number(a.pct));

    return (
      <section key={frame}>
        <h2>{frame} signals</h2>
        {view !== "Overview" && (
          <form>
            <input type="hidden" name="view" value={frame} />
            <label>
              {frame === "Daily" ? "Trading session" : "Week starting Monday"}
              <input type="date" name="date" defaultValue={day} min={frame === "Weekly" ? "1970-01-05" : undefined} step={frame === "Weekly" ? 7 : 1} />
            </label>
            <label>Ticker<input name="q" defaultValue={p.q} placeholder="Search symbol" /></label>
            <label>Instrument
              <select name="type" defaultValue={p.type}>
                <option value="">All</option>
                <option value="STOCK">Stock</option>
                <option value="INDEX">Index</option>
              </select>
            </label>
            <label>Sort
              <select name="sort" defaultValue={p.sort}>
                <option value="symbol">Symbol A–Z</option>
                <option value="pct">% above Fib ↓</option>
              </select>
            </label>
            <button>Apply</button>
          </form>
        )}
        <div className="run-head">
          <h3>{frame === "Weekly" ? "Week starting" : "Session"} {run.day}</h3>
          <span className={`status-badge ${run.status}`}>{run.match_count ?? "—"} signals</span>
        </div>
        {run.last && <p className="meta">Final session {run.last} · Universe {run.snapshot}</p>}
        <p className="meta">Latest success {success ? time(success.completed_at) : "Unavailable"} · Scan age 0h</p>
        {!filtered.length ? (
          <div className="state-banner info"><p>No symbols match these filters.</p></div>
        ) : (
          <div className="overflow-x-auto">
            <table>
              <thead>
                <tr>
                  {["Symbol / details", "Type", "Previous close", "Previous Fib", "Signal close", "Current Fib", "Above Fib"].map((t) => (
                    <th key={t}>{t}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filtered.map((r) => (
                  <tr key={r.instrument_type + r.symbol}>
                    <td>
                      <details>
                        <summary>{r.symbol}</summary>
                        <p>Previous {fmt(r.previous_close)} ≤ {fmt(r.previous_fib)}</p>
                        <p>Signal {fmt(r.close)} &gt; {fmt(r.fib)}</p>
                        {r.instrument_type === "STOCK" && /^[A-Z0-9]+$/.test(r.symbol) && (
                          <a href={"https://www.tradingview.com/chart/?symbol=" + encodeURIComponent("NSE:" + r.symbol) + "&interval=" + (frame === "Daily" ? "D" : "W")}>
                            Open chart ↗
                          </a>
                        )}
                      </details>
                    </td>
                    <td>{r.instrument_type}</td>
                    {["previous_close", "previous_fib", "close", "fib"].map((k) => (
                      <td key={k}>{fmt(r[k as keyof typeof r])}</td>
                    ))}
                    <td className="gain">{fmt(r.pct)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    );
  });

  return (
    <>
      {nav}
      <span className="fixture-notice">Test fixture — not live data</span>
      <h1>{view === "History" ? "Scan history" : view}</h1>
      {panels}
    </>
  );
}
