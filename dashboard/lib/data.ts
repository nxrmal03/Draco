import "server-only";
import { Pool } from "pg";
export type Frame = "Daily" | "Weekly";
let pool: Pool;
function db() {
  if (!process.env.DASHBOARD_DATABASE_URL)
    throw Error("Missing database configuration");
  return (pool ||= new Pool({
    connectionString: process.env.DASHBOARD_DATABASE_URL,
    max: 3,
    connectionTimeoutMillis: 8000,
    statement_timeout: 12000,
  }));
}

// ---------------------------------------------------------------------------
// Test fixture data — only active when DRACO_TEST_FIXTURE=1 AND NODE_ENV is
// not "production". Never set in Vercel/production deployments.
// ---------------------------------------------------------------------------
function isFixtureMode() {
  return (
    process.env.DRACO_TEST_FIXTURE === "1" &&
    process.env.NODE_ENV !== "production"
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const FIXTURE_RUNS: Record<Frame, any[]> = {
  Daily: [
    { day: "2024-12-02", status: "success", match_count: 3, completed_at: new Date("2024-12-02T05:00:00.000Z"), detail: "matched: 3; incomplete history: none", unmapped_count: 2, eligible_count: 148, missing: "none", snapshot: "2024-12-01" },
    { day: "2024-11-29", status: "success", match_count: 1, completed_at: new Date("2024-11-29T05:00:00.000Z"), detail: "matched: 1; incomplete history: none", unmapped_count: 0, eligible_count: 150, missing: "none", snapshot: "2024-11-28" },
    { day: "2024-11-28", status: "failed",  match_count: null, completed_at: new Date("2024-11-28T05:00:00.000Z"), detail: "error: scan timed out", unmapped_count: null, eligible_count: null, missing: "", snapshot: null },
  ],
  Weekly: [
    { day: "2024-11-25", status: "success", match_count: 5, completed_at: new Date("2024-11-29T05:00:00.000Z"), unmapped_count: 0, eligible_count: 150, missing: "none", last: "2024-11-29", snapshot: "2024-11-25" },
    { day: "2024-11-18", status: "success", match_count: 2, completed_at: new Date("2024-11-22T05:00:00.000Z"), unmapped_count: 1, eligible_count: 149, missing: "none", last: "2024-11-22", snapshot: "2024-11-18" },
  ],
};

const FIXTURE_SIGNALS: Record<Frame, Record<string, unknown>[]> = {
  Daily: [
    { symbol: "INFY",     instrument_type: "STOCK", previous_close: "1918.30", previous_fib: "1950.00", close: "1976.40", fib: "1945.00", pct: "1.61" },
    { symbol: "NIFTY",    instrument_type: "INDEX", previous_close: "24498.00", previous_fib: "24600.00", close: "24752.15", fib: "24580.00", pct: "0.70" },
    { symbol: "RELIANCE", instrument_type: "STOCK", previous_close: "2448.50", previous_fib: "2460.00", close: "2481.75", fib: "2455.00", pct: "1.09" },
  ],
  Weekly: [
    { symbol: "HDFCBANK",  instrument_type: "STOCK", previous_close: "1738.00", previous_fib: "1750.00", close: "1778.60", fib: "1748.00", pct: "1.75" },
    { symbol: "ICICIBANK", instrument_type: "STOCK", previous_close: "1270.00", previous_fib: "1285.00", close: "1298.40", fib: "1282.00", pct: "1.28" },
    { symbol: "NIFTY",     instrument_type: "INDEX", previous_close: "24350.00", previous_fib: "24500.00", close: "24752.15", fib: "24490.00", pct: "1.07" },
    { symbol: "TCS",       instrument_type: "STOCK", previous_close: "4198.00", previous_fib: "4220.00", close: "4253.75", fib: "4215.00", pct: "0.92" },
    { symbol: "WIPRO",     instrument_type: "STOCK", previous_close: "571.00",  previous_fib: "578.00",  close: "585.30",  fib: "576.00",  pct: "1.61" },
  ],
};

export async function runs(frame: Frame) {
  if (isFixtureMode()) return FIXTURE_RUNS[frame] as unknown[];
  const sql =
    frame === "Daily"
      ? `
    select r.session::text AS day,r.completed_at,r.status,r.match_count,r.detail,
      s.member_count-m.mapped unmapped_count,
      case when s.session is not null and r.detail like '%; incomplete history: %'
        then m.mapped - case when split_part(r.detail,'; incomplete history: ',2)='none' then 0
        else cardinality(string_to_array(split_part(r.detail,'; incomplete history: ',2),', ')) end end eligible_count,
      split_part(r.detail,'; incomplete history: ',2) missing,s.session::text snapshot
    from kite_daily.scan_runs r left join kite_daily.universe_snapshots s using(session)
    left join (select session,count(*) mapped from kite_daily.fno_membership group by session) m using(session)
    order by r.session desc`
      : `
    select week_start::text AS day,completed_at,'success' status,match_count,eligible_count,unmapped_count,
      coalesce(nullif(array_to_string(missing_history,', '),''),'none') missing,
      last_session::text AS last,snapshot_date::text snapshot from kite_weekly.scan_runs order by week_start desc`;
  return (await db().query(sql)).rows;
}
export async function signals(frame: Frame, day: string) {
  if (isFixtureMode()) return FIXTURE_SIGNALS[frame];
  const source =
    frame === "Daily" ? "kite_daily.signals" : "kite_weekly.signals";
  const date = frame === "Daily" ? "session" : "week_start";
  const pct =
    frame === "Daily" ? "distance_above_pct" : "100*(close-fib)/NULLIF(fib,0)";
  return (
    await db().query(
      `select symbol,instrument_type,previous_close,previous_fib,close,fib,${pct} pct from ${source} where ${date}=$1 order by symbol`,
      [day],
    )
  ).rows;
}
