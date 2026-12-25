import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
// Convex bills every run, idle ones too: one a minute is 1,440 function calls a day.
crons.interval("expire account state", { minutes: 1 }, internal.accounts.sweep, {});
crons.interval("discard expired listeners and frames", { minutes: 1 }, internal.live.sweep, {});
crons.interval("reclaim superseded snapshot layers", { minutes: 5 }, internal.sync.sweep, {});
crons.interval("expire uploads and points, and remove retired bytes", { minutes: 5 }, internal.points.sweep, {});
crons.interval("report aggregate totals", { hours: 1 }, internal.metrics.report, {});
crons.interval("copy erasure records", { hours: 6 }, internal.recovery.copyFences, {});
crons.interval("check sign-in and sync", { minutes: 1 }, internal.health.signInAndSync, {});
crons.interval("check storage", { minutes: 5 }, internal.health.storage, {});
crons.interval("check email", { minutes: 5 }, internal.health.email, {});
export default crons;
