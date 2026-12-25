import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
// Convex bills every run, idle ones too, and every function an action calls: one a minute is 1,440 calls a day.
// The sweeps are a backstop. What must not wait for one is refused once it expired, or schedules its own.
crons.interval("check sign-in, sync, storage and email", { minutes: 2 }, internal.health.run, {});
crons.interval("expire account state and lost connections", { hours: 1 }, internal.accounts.sweep, {});
crons.interval("expire uploads and points, and remove retired bytes", { hours: 1 }, internal.points.sweep, {});
crons.interval("reclaim superseded snapshot layers", { hours: 6 }, internal.sync.sweep, {});
// A day's totals can be measured for 5 hours (metrics.ts gaugeMs).
crons.interval("report aggregate totals", { hours: 3 }, internal.metrics.report, {});
crons.interval("copy erasure records", { hours: 6 }, internal.recovery.copyFences, {});
export default crons;
