// attempts-sink.mts — carry the worker's close records out of the run-scoped
// mount before it is torn down (#393; the read is #2110, the persist #2112).
//
// close-report.sh appends every SANDCASTLE_ATTEMPT line to
// <HOST_ATTEMPTS_DIR>/attempts.log, a writable mount no `| tail` on the worker's
// stdout can truncate (#2106). main.mts's driveMirrorStop() removes that dir on
// EVERY exit, and the host's #283 stranded-close reconcile (execute-lib.sh) reads
// the records only AFTER main.mts has exited — so they must be copied to a path
// outside the mount first.
//
// That copy used to live inline on main.mts's SUCCESS path only. The catch path
// tore the mount down and rethrew, so on a FAILED run the reconcile read an empty
// sink: a ticket the worker had already closed stayed closed with its commit on
// no branch but the worker's (run 8375, 2026-11-28). It is a function so both
// exits call the same thing, and so it can be tested without running a sandbox.
//
// Best-effort by contract: this is a reconcile MIRROR. An absent sink (a bare
// run, a worker that closed nothing) returns "", and a persist that cannot be
// written is reported and swallowed — neither may turn a run red, nor mask the
// error a failing run is already throwing.
import { readFileSync, writeFileSync } from "node:fs";

export function captureAttemptsSink(attemptsDir: string, persistPath?: string): string {
  let sink = "";
  try {
    sink = readFileSync(`${attemptsDir}/attempts.log`, "utf8");
  } catch {
    // no sink written this run
  }
  if (persistPath) {
    try {
      writeFileSync(persistPath, sink);
    } catch (err) {
      console.log(
        `worker: could not persist the attempts sink for the #283 reconcile (reconcile mirror only, non-fatal): ${err}`,
      );
    }
  }
  return sink;
}
