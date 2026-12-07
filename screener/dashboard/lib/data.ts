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
export async function runs(frame: Frame) {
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
