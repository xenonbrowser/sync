import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
// Convex bills every run, idle ones too, and every function an action calls: one a minute is 1,440 calls a day.
crons.interval("expire account state", { minutes: 1 }, internal.accounts.sweep, {});
crons.interval("reclaim superseded snapshot layers", { minutes: 15 }, internal.sync.sweep, {});
crons.interval("expire uploads and points, and remove retired bytes", { minutes: 15 }, internal.points.sweep, {});
crons.interval("report aggregate totals", { hours: 1 }, internal.metrics.report, {});
crons.interval("copy erasure records", { hours: 6 }, internal.recovery.copyFences, {});
crons.interval("check sign-in, sync, storage and email", { minutes: 5 }, internal.health.run, {});
export default crons;
