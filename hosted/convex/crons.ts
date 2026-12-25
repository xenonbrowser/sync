import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
// Convex bills every run, idle ones too, and every function an action calls: one a minute is 1,440 calls a day.
// The status page starts the service's checks of itself (health.ts), so a deployment without one has none.
// The sweeps are a backstop. What must not wait for one is refused once it expired, or schedules its own.
crons.interval("expire account state and lost connections", { hours: 6 }, internal.accounts.sweep, {});
crons.interval("expire uploads and points, and remove retired bytes", { hours: 6 }, internal.points.sweep, {});
crons.interval("reclaim superseded snapshot layers", { hours: 6 }, internal.sync.sweep, {});
// A day's totals can be measured from one to six hours after it closed (metrics.ts graceMs, gaugeMs).
crons.daily("report aggregate totals", { hourUTC: 2, minuteUTC: 0 }, internal.metrics.report, {});
crons.interval("copy erasure records", { hours: 6 }, internal.recovery.copyFences, {});
export default crons;
