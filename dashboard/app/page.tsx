import { Frame, runs, signals } from "../lib/data";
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
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Params>;
}) {
  const p = await searchParams;
  const view = ["Daily", "Weekly", "History"].includes(p.view || "")
    ? p.view
    : "Overview";
  const frames: Frame[] =
    view === "Daily" || view === "Weekly" ? [view] : ["Daily", "Weekly"];
  const nav = (
    <nav className="view-nav">
      {["Overview", "Daily", "Weekly", "History"].map((v) => (
        <a
          aria-current={v === view ? "page" : undefined}
          key={v}
          href={"?view=" + v}
        >
          {v}
        </a>
      ))}
    </nav>
  );
  try {
    const panels = await Promise.all(
      frames.map(async (frame) => {
        const history = await runs(frame);
        if (view === "History")
          return (
            <section key={frame}>
              <h2>{frame} scan history</h2>
              {history.length === 0 && <div className="state-banner info"><p>No saved runs found.</p></div>}
              {history.map((r) => (
                <details key={r.day} className="hist-entry">
                  <summary>
                    <div className="run-head">
                      <span>{r.day}</span>
                      <span className={`status-badge ${r.status}`}>{r.match_count ?? "—"} signals</span>
                    </div>
                  </summary>
                  <p className="meta">
                    {time(r.completed_at)} · Eligible{" "}
                    {r.eligible_count ?? "—"} · Unmapped{" "}
                    {r.unmapped_count ?? "—"}
                  </p>
                  <p className="meta">Incomplete history: {r.missing || "none"}</p>
                </details>
              ))}
            </section>
          );
        const day =
          (view === "Overview" ? undefined : p.date) || history[0]?.day;
        const run = history.find((r) => r.day === day);
        const success = history.find((r) => r.status === "success");
        const rows = run ? await signals(frame, run.day) : [];
        const filtered = rows.filter(
          (r) =>
            r.symbol.includes((p.q || "").toUpperCase()) &&
            (!p.type || r.instrument_type === p.type),
        );
        if (p.sort === "pct")
          filtered.sort((a, b) => Number(b.pct) - Number(a.pct));
        return (
          <section key={frame}>
            <h2>{frame} signals</h2>
            {view !== "Overview" && (
              <form>
                <input type="hidden" name="view" value={frame} />
                <label>
                  {frame === "Daily"
                    ? "Trading session"
                    : "Week starting Monday"}
                  <input
                    type="date"
                    name="date"
                    defaultValue={day}
                    min={frame === "Weekly" ? "1970-01-05" : undefined}
                    step={frame === "Weekly" ? 7 : 1}
                  />
                </label>
                <label>
                  Ticker
                  <input
                    name="q"
                    defaultValue={p.q}
                    placeholder="Search symbol"
                  />
                </label>
                <label>
                  Instrument
                  <select name="type" defaultValue={p.type}>
                    <option value="">All</option>
                    <option value="STOCK">Stock</option>
                    <option value="INDEX">Index</option>
                  </select>
                </label>
                <label>
                  Sort
                  <select name="sort" defaultValue={p.sort}>
                    <option value="symbol">Symbol A–Z</option>
                    <option value="date">Signal date</option>
                    <option value="pct">% above Fib ↓</option>
                  </select>
                </label>
                <button>Apply</button>
              </form>
            )}
            {!run ? (
              <div className="state-banner info">
                <p>No persisted {frame.toLowerCase()} run for {day || "this timeframe"}.</p>
              </div>
            ) : (
              <>
                <div className="run-head">
                  <h3>{frame === "Weekly" ? "Week starting" : "Session"} {day}</h3>
                  <span className={`status-badge ${run.status}`}>{run.match_count ?? "—"} signals</span>
                </div>
                {run.last && (
                  <p className="meta">
                    Final session {run.last} · Universe {run.snapshot}
                  </p>
                )}
                <p className="meta">
                  Latest success{" "}
                  {success ? time(success.completed_at) : "Unavailable"} · Scan age{" "}
                  {Math.max(0, Math.floor((Date.now() - run.completed_at.getTime()) / 3600000))}h
                </p>
                {run.status === "failed" ? (
                  <div className="state-banner error"><p>Saved scan failed — no signal data available.</p></div>
                ) : !filtered.length ? (
                  <div className="state-banner info"><p>
                    {!rows.length && run.match_count === 0
                      ? "Completed with zero matches."
                      : rows.length
                        ? "No symbols match these filters."
                        : "Signal rows unavailable."}
                  </p></div>
                ) : (
                  <div className="overflow-x-auto">
                    <table>
                      <thead>
                        <tr>
                          {[
                            "Symbol / details",
                            "Type",
                            "Previous close",
                            "Previous Fib",
                            "Signal close",
                            "Current Fib",
                            "Above Fib",
                          ].map((t) => (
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
                                <p>
                                  Previous {fmt(r.previous_close)} ≤{" "}
                                  {fmt(r.previous_fib)}
                                </p>
                                <p>
                                  Signal {fmt(r.close)} &gt; {fmt(r.fib)}
                                </p>
                                {r.instrument_type === "STOCK" &&
                                  /^[A-Z0-9]+$/.test(r.symbol) && (
                                    <a
                                      href={
                                        "https://www.tradingview.com/chart/?symbol=" +
                                        encodeURIComponent("NSE:" + r.symbol) +
                                        "&interval=" +
                                        (frame === "Daily" ? "D" : "W")
                                      }
                                    >
                                      Open chart ↗
                                    </a>
                                  )}
                              </details>
                            </td>
                            <td>{r.instrument_type}</td>
                            {[
                              "previous_close",
                              "previous_fib",
                              "close",
                              "fib",
                            ].map((k) => (
                              <td key={k}>{fmt(r[k])}</td>
                            ))}
                            <td className="gain">{fmt(r.pct)}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </section>
        );
      }),
    );
    return (
      <>
        {nav}
        <h1>{view === "History" ? "Scan history" : view}</h1>
        {panels}
      </>
    );
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    const reasons: Record<string,string> = {
      ENOTFOUND: "The database hostname could not be resolved.",
      EAI_AGAIN: "The DNS lookup timed out.",
      "28P01": "Supabase rejected the reader password.",
      "42501": "The reader lacks permission to read a required table.",
      "42P01": "A required screener table is missing.",
      SELF_SIGNED_CERT_IN_CHAIN: "The database TLS certificate needs a trusted CA.",
      UNABLE_TO_VERIFY_LEAF_SIGNATURE: "The database TLS certificate needs a trusted CA.",
      UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "The database TLS certificate needs a trusted CA.",
    };
    return (
      <>
        {nav}
        <h1>Scan data unavailable</h1>
        <div className="state-banner error">
          <p>{reasons[code] || "The database query failed. Refresh to retry."}</p>
        </div>
      </>
    );
  }
}
