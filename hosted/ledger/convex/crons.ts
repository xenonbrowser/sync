import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval("purge expired deletion records", { hours: 24 }, internal.ledger.purge, {});
export default crons;
