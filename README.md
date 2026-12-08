# ColdFusion "Datasource Not Found" Repro

An isolated reproduction harness for an Adobe ColdFusion issue: after a restart under heavy
concurrent (bot) traffic, `onApplicationStart()` fails with "datasource not found" for a
per-application datasource (`this.datasources`), and the failure **persists** until the
service is restarted again, even though `onApplicationStart()` never completed.

The stack mirrors bennadel.com: `ortussolutions/commandbox:jdk21`, `adobe@2025.0.14`,
`FINALIZE_STARTUP` baked into the image, MySQL `8.0.28`. The datasource struct is the
same as the blog's, with the connection values hard-coded.

## Summary of findings

- **Reproduced 3 times in 490 restarts** (about 0.6%) on ACF 2025.0.14 / Java 21 under load.
  The most reliable settings so far are the hit-1/hit-3 ones: full container restart,
  concurrency 200, `--gate ready-log` (3 hits are too few to rank settings).
- **The failure starts at the very first `onApplicationStart()` in the new JVM.** Its first
  query throws `Datasource repro could not be found` (37-66ms after start). Every later start
  fails the same way, tens of thousands of times, even though every request sets
  `this.datasources` again. No request ever succeeds in that JVM.
- **ColdFusion never creates the per-application datasource in the failing JVM.** Compared
  with a healthy JVM, the broken one has zero `CFDataSource`, `DataSourceDef`,
  `JRunDataSource` and `JDBCPool` objects, zero MySQL driver objects, and no
  `app_DsnRepro_repro` (CF's internal per-app datasource name) anywhere in the heap.
  `getApplicationMetadata()` still lists the datasource.
- **The broken state belongs to the application object, not the server.** A second app with a
  different name and the same datasource definition works in the same JVM. Touching
  `Application.cfc` does not recover; `applicationStop()` does (workaround).
- **No CFML-visible trigger.** Timing and overlap of concurrent pseudo-constructors,
  concurrency 200-2000, 1 CPU, slow or failing first starts (forced) did not raise the rate.
  See [Hit comparison](#hit-comparison-both-hits-vs-327-clean-trials) and
  [Hit 3](#hit-3-2026-12-08-heap-and-histogram-show-the-datasource-was-never-created).

Evidence per hit is under `results/` (forensics folders and `.gz` copies of the raw logs and
events). Heap dumps are not in the repository because they contain Adobe code; they are kept
locally and are available on request.

## Layout

```
docker-compose.yaml             cfml (port 8090), mysql, load (node:24-alpine, idle)
docker-compose.server-dsn.yaml  Control C1: server-level datasource image variant
cfml/docker/                    Dockerfile, server.json, server-dsn.json, CFConfig
cfml/app/wwwroot/Application.cfc  Mirrors the blog + REPRO_* knobs + probe instrumentation
cfml/app/wwwroot/index.cfm      Hello world (SELECT against the per-app datasource)
cfml/app/wwwroot/forensics/     Different app name, same datasource (only after a failure)
cfml/app/core/Widget.cfc        Stand-in for the blog's Injector/Logger (CFC compile in start)
load/load.mjs                   Load generator (runs inside the load container)
bin/trial.mjs                   Trial orchestrator (runs on the host)
bin/forensics.sh                Evidence capture while a persistent failure is live
bin/analysis/                   Ad-hoc event analysis (tl.py timeline, cmp.py per-trial start #1 metrics, win.py overlap windows)
results/                        One directory per run (bulk raw files git-ignored)
```

## Quick start

```sh
docker compose build          # One-time: bakes the CF engine into the image.
docker compose up -d --wait
curl -i http://127.0.0.1:8090/
node bin/trial.mjs --label baseline --trials 20 --concurrency 500
```

`bin/trial.mjs` brings the stack up (applying any `REPRO_*` env), does one unloaded warm-up
restart, then runs the trials. On the first `PERSISTENT_CONFIRMED` trial it **stops and
leaves the server broken**. Run `./bin/forensics.sh` before restarting anything.

## One trial

1. Precondition: a sequential request returns 200. If not, it does an unloaded recovery
   restart. Streak mode skips this after a hit.
2. `load.mjs` starts against the running server. After `--warm-ms`, ColdFusion is restarted
   with the load still running.
3. Load keeps hammering through the outage with no backoff and a new TCP connection per
   request. It runs for `--after-ms` past the first response from the new JVM.
4. Quiet for 5s, then 10 sequential verdict requests.
5. Verdict:
   - `CLEAN`: no errors.
   - `TRANSIENT` or `TRANSIENT_DSN`: errors under load, but recovered.
   - `PERSISTENT`: at least 9 of 10 verdict requests are dsn-not-found.
     `PERSISTENT_CONFIRMED` means it is still failing after 60s with no traffic.
   - `PERSISTENT_OTHER`: persistent, with a different error.
   - `OTHER`: setup or measurement problem; excluded from the hit rate.

Each trial writes these files to `results/<run>/`:

- `trial-NN-load.ndjson`: every HTTP response.
- `trial-NN-events.ndjson`: the ColdFusion probe events.
- `trial-NN-cfml.log`: container stdout.
- A record appended to `trials.ndjson`.

The run also writes `summary.json`, with the hit rate and Wilson 95% interval, the longest
streak of consecutive failed boots, and whether any `neo-*.xml` file changed.

**Git:** `.gitignore` excludes the bulk raw files (`*-load.ndjson`, `*.log`, `*events.ndjson`,
`*.hprof`). `config.json`, `summary.json`, `trials.ndjson` and the forensics text files are
tracked. The raw logs and events for the PERSISTENT hits are tracked as `.gz` copies
(`smoke-gate-readylog/trial-01-*`, `forensics-2026-12-07T15-06-22Z/*`,
`inplace-c1000-comp20/trial-03-*`). Gzip the raw files of any new hit the same way
(`gzip -9 -k <file>`).

**Load fidelity check:** each trial reports `accepted1s`, the number of requests that
connected within 1s of the listener opening. If it is under ~100, the load is not
realistic enough and the result means nothing.

## trial.mjs options

| Option | Default | Notes |
|---|---|---|
| `--trials` | 20 | |
| `--concurrency` | 500 | Number of load workers. |
| `--variant` | restart | `restart`, `kill` (SIGKILL + start), `recreate` (cold container) |
| `--stop-timeout` | 10 | Seconds before `docker compose restart` SIGKILLs (see Gotchas). |
| `--gate` | none | `none`, `first-ok` (one request until a 200, then the herd), `ready-log` (no traffic until server.log says services are available) |
| `--warm-ms` / `--after-ms` | 3000 / 20000 | |
| `--streak` | off | Keep restarting through failures; records consecutive failed boots. |
| `--stop-on-hit false` | | Don't stop on a confirmed hit. |
| `--skip-setup` | | Don't run `up -d` and the warm-up restart. |
| `--forensics false` | on | On any PERSISTENT* verdict, run `bin/forensics.sh` into `trial-NN-forensics/` (3 thread dumps, class histogram, heap dump, then the recovery steps) before anything restarts. Also captures one healthy baseline per run (first CLEAN trial) into `trial-NN-baseline-forensics/`. |
| `--heap false` | on | Skip heap dumps (about 80MB each). |

## Application knobs (env vars)

These are read at runtime by `Application.cfc`. Changing them needs a container recreate
(`trial.mjs` does this in setup), not a rebuild.

| Variable | Default | Effect |
|---|---|---|
| `REPRO_LOG` | min | `off`, `min` (lifecycle and errors, plus the first 400 other events per JVM), `full` |
| `REPRO_DSN_MODE` | app | `server` uses the server-level `repro_server` datasource (requires the C1 image) |
| `REPRO_REQUEST_TIMEOUT` | 20 | `cfsetting requestTimeout` |
| `REPRO_START_SLEEP_BEFORE_MS` / `_AFTER_MS` | 0 | Sleep before or after the query in `onApplicationStart()` |
| `REPRO_START_COMPONENTS` | 1 | Number of CFCs instantiated before the query |
| `REPRO_START_SQL_SLEEP_MS` | 0 | `SELECT SLEEP()` through the app datasource, before the settings query in `onApplicationStart()` |
| `REPRO_START_SQL_SLEEP_STARTS` | 1 | Only the first N starts per JVM run the SQL sleep |
| `REPRO_INDUCE_START_FAILURES` | 0 | The first N starts in each JVM throw |
| `REPRO_INDUCE_START_FAILURES_AT` | before | `before` or `after` the query |

Example:
`REPRO_START_SLEEP_AFTER_MS=5000 node bin/trial.mjs --label sleep-after-5s --concurrency 1000`

## Plan / order of work

1. Run the baseline at concurrency 500. If fewer than ~50% of trials hit, escalate one
   step at a time:
   1. Concurrency 1000–2000.
   2. `cpus: 1` on `cfml` in compose.
   3. `--variant recreate`.
   4. `REPRO_START_COMPONENTS=20`.
   5. The sleep and request-timeout knobs.
2. On the first hit, run `./bin/forensics.sh`.
3. Run the 2×2 of timing vs concurrency:

   | | Single request | Many requests |
   |---|---|---|
   | At the moment the listener opens | `--concurrency 1` | baseline |
   | After services are ready | `--concurrency 1 --gate ready-log` | `--gate ready-log` |

4. Run the controls:
   - C1, server-level datasource: see the header of `docker-compose.server-dsn.yaml`.
   - C4, probes off: `REPRO_LOG=off`.
5. Run the induced-failure sweep under load (`REPRO_INDUCE_START_FAILURES=1` at concurrency
   500).

## Results so far

### Reproduced on 2026-12-07

**Trial `smoke-gate-readylog`** (concurrency 200, `--gate ready-log`, `restart`) ended in
`PERSISTENT_CONFIRMED` on its first trial:

- All 39,690 load responses after the restart were dsn-not-found.
- All 10 verdict requests failed, and all 5 confirmation requests failed after 60s with no
  traffic.

The error:

```
Database: Datasource repro could not be found.
Caused by: java.sql.SQLException: Datasource repro could not be found.
  at coldfusion.sql.DataSrcImpl.validate(DataSrcImpl.java:97)
  at coldfusion.sql.SqlImpl.validate(SqlImpl.java:313)
  at coldfusion.tagext.sql.QueryTag.doValidate(QueryTag.java:828)
```

Evidence from the events and forensics:

- **The application config still lists the datasource.** At the moment of the first
  failure, `getApplicationMetadata()` shows `datasource = "repro"` and
  `datasources = "repro"`. The lookup at query time fails anyway.
- **`onApplicationStart()` IS re-run on every request.** There were 39,705 `start.enter`
  events in one JVM, one per request, and each one failed at the query. CF does not cache a
  half-started application. What stays broken is the per-application datasource lookup.
- **The first application start overlapped with other requests' pseudo-constructors.**
  Start #1 began 80ms after the first request, while about 20 other threads were still
  inside the pseudo-constructor (setting `this.datasources`).
- **The broken state is per-application, not server-wide.** The forensics app, with a
  different app name and an identical datasource definition, queried fine while the main
  app was failing.
- **Touching `Application.cfc` did not recover it.**
- **`applicationStop()` on the main app DID recover it.** The next request came back 200.
  This suggests a production recovery that doesn't need a service restart.
- **No `neo-*.xml` file changed**, so nothing was persisted to disk.

### Hit comparison (both hits vs 327 clean trials)

- **The very first `onApplicationStart()` query in the new JVM fails.** In both hits, start #1
  threw "Datasource repro could not be found" (37ms and 66ms after it began). No start, and no
  request, ever succeeded in that JVM. Across all 327 clean trials, start #1 never failed except
  when the failure was induced. So the app's datasource is missing from the start; it is not a
  working datasource that later breaks.
- **Every later start fails the same way**, even though each request runs the pseudo-constructor
  (`this.datasources`) again: 39,705 and 23,286 failed starts. Only `applicationStop()` (a new
  application object) recovers.
- **Overlap with other requests' pseudo-constructors does not separate hits from clean trials.**
  At the moment start #1 began, 3 and 9 other requests were inside the pseudo-constructor, and
  12/15 and 11/20 pseudo-constructors began/ended while it ran. Clean trials have the same overlap
  (median 4 pseudo-constructors begun while start #1 ran, 90th percentile 16; up to 11 in flight).
  The hits sit inside the normal range on every timing measure: time from the first
  pseudo-constructor's end to start #1, and pseudo-constructor ends 10ms before and 0-10ms and
  0-40ms after start #1 began. The hit 1 value for 0-10ms after (15 vs median 6) is the only
  outlier, and hit 2 (7) is not.
- **Nothing else stands out.** Start #1 ran on request 8 in hit 1 and request 1 in hit 2
  (clean trials vary the same way). The old JVM's shutdown differed (hit 1: unloaded,
  container restart; hit 2: under load, in-place).
- **Conclusion:** the deciding event is inside ColdFusion, between start #1 beginning and its
  first datasource lookup (sub-millisecond to tens of ms), below what CFML probes can see. The
  next hit's automatic heap dump (`--forensics`, on by default) is the best evidence for
  where the per-application datasource registration went.

### Hit 3 (2026-12-08): heap and histogram show the datasource was never created

Run `rerun-hit1-readylog-c200` (the hit-1 settings: `restart`, concurrency 200,
`--gate ready-log`, `--stop-timeout 5`, all `REPRO_*` defaults) hit on trial 166 of 166.
Evidence: `results/2026-12-08T10-42-35-995Z-rerun-hit1-readylog-c200/trial-166-forensics/`,
healthy baseline in `trial-01-baseline-forensics/`.

- Same shape as hits 1 and 2: start #1 (request 2) failed 39ms after it began, and every
  start after it failed (about 28,000). Touching `Application.cfc` did not recover it;
  `applicationStop()` did. The forensics app (different name, same definition) queried fine.
- **The broken JVM never created the per-application datasource.** The class histogram,
  taken before any recovery step, compared with the healthy baseline:

  | Class | Healthy | Broken |
  |---|---|---|
  | `coldfusion.sql.CFDataSource` | 1 | 0 |
  | `coldfusion.sql.DataSourceDef` | 1 | 0 |
  | `coldfusion.server.j2ee.sql.JRunDataSource` | 1 | 0 |
  | `coldfusion.server.j2ee.sql.pool.JDBCPool` / `JDBCManager` | 1 / 1 | 0 / 0 |
  | `com.mysql.cj.jdbc.ConnectionImpl` | 22 | 0 |
  | any `com.mysql.cj.*` object (driver never initialized) | many | 0 |

- The string `app_DsnRepro_repro` (CF's internal name for the per-app datasource) occurs
  in the healthy heap and does not occur anywhere in the broken heap.
- `server.log` for the failing boot is identical (same lines) to the boots before it.
- So this is not a registration that was made and then lost. ColdFusion skipped creating
  the datasource for this application, and never retries for the life of the application
  object, even though `this.datasources` is supplied on every request.

### Hit rates (2026-12-07)

| Run | Trials | Result | Persistent-failure rate (95% interval) | Median `accepted1s` |
|---|---|---|---|---|
| `rate-nogate-c200` | 10 | 9 CLEAN, 1 TRANSIENT | 0 (0–0.28) | 796 |
| `rate-readylog-c200` | 10 | 10 CLEAN | 0 (0–0.28) | 896 |
| `rate-nogate-c1000` | 10 | 6 CLEAN, 4 TRANSIENT | 0 (0–0.28) | ~1450 |
| `rate-nogate-c2000` | 10 | 6 CLEAN, 4 TRANSIENT | 0 (0–0.28) | ~2400 |
| `rate-nogate-c1000-cpu1` (`REPRO_CPUS=1`) | 10 | 3 CLEAN, 7 TRANSIENT | 0 (0–0.28) | 1000 (all) |
| `inplace-c1000-v2` (`--variant inplace`) | 10 | 9 CLEAN, 1 TRANSIENT | 0 (0–0.28) | ~1500 |
| `inplace-c1000-comp20` (`inplace`, `REPRO_START_COMPONENTS=20`) | 10 | 5 CLEAN, 4 TRANSIENT, **1 PERSISTENT_CONFIRMED** | 0.10 (0.02–0.40) | ~1510 |
| `inplace-c1000-comp20-b` (`inplace`, `REPRO_START_COMPONENTS=20`) | 20 | 16 CLEAN, 4 TRANSIENT | 0 (0–0.16) | ~1530 |
| `inplace-c1000-comp20-c` (`inplace`, `REPRO_START_COMPONENTS=20`) | 50 | 39 CLEAN, 11 TRANSIENT | 0 (0–0.07) | ~1490 |
| `restart-c1000-comp20` (`restart`, `REPRO_START_COMPONENTS=20`) | 50 | 43 CLEAN, 7 TRANSIENT | 0 (0–0.07) | ~1470 |
| `restart-c1000-comp20-b` (`restart`, `REPRO_START_COMPONENTS=20`) | 50 | 38 CLEAN, 12 TRANSIENT | 0 (0–0.07) | ~1560 |
| `restart-c1000-comp20-sqlsleep3s` (`REPRO_START_SQL_SLEEP_MS=3000`) | 20 | 15 CLEAN, 5 TRANSIENT | 0 (0–0.16) | 1000 (all) |
| `restart-c1000-comp20-sqlsleep25s` (`REPRO_START_SQL_SLEEP_MS=25000`, `--after-ms 35000`) | 20 | 20 TRANSIENT | 0 (0–0.16) | 1000 (all) |
| `restart-c1000-comp20-induce1-before` (`REPRO_INDUCE_START_FAILURES=1`, `_AT=before`) | 20 | 20 TRANSIENT | 0 (0–0.16) | ~1470 |
| `restart-c1000-comp20-induce1-after` (`REPRO_INDUCE_START_FAILURES=1`, `_AT=after`) | 20 | 20 TRANSIENT | 0 (0–0.16) | ~1550 |
| `rerun-hit1-readylog-c200` (2026-12-08; hit-1 settings, `--gate ready-log`, c200) | 166 | 126 CLEAN, 39 TRANSIENT, **1 PERSISTENT_CONFIRMED** (trial 166) | 0.006 (0.001–0.033) | 729 |

All TRANSIENT errors at c1000, c2000 and cpu1 were the `serializeJSON` bug (CF-4232120), thrown
from `index.cfm` while the application was starting. None were datasource errors. Raising
concurrency did not raise the persistent-failure rate, and neither did limiting the
container to 1 CPU. With 1 CPU, `onApplicationStart()` took about 500–600ms instead of
about 270ms, and throughput fell by about 9x. Total so far: 1 hit in 64 restarts.

In-place restarts (`inplace-c1000-v2`, JVM restarted inside the running container):
- The TRANSIENT was CF-4232120 again.
- 3 of 10 graceful stops hung under load and were SIGKILLed after 10s. The first attempt
  (`inplace-c1000`, no SIGKILL fallback) hung in 4 of 10 trials: runwar's shutdown hook
  sat in `Undertow.stop()` waiting for an XNIO I/O thread that busy-spun at 100% CPU. The
  dying JVM kept accepting connections and answering "The Runtime/ClientScope service is
  not available" for as long as it was alive.
- While a JVM is stopping, in-flight requests can get `java.sql.SQLException: Could not
  locate app_DsnRepro_repro ... has not been configured`, 8ms after "Stopping server".
  This is the old JVM tearing down the pool. It does not persist and is not the startup
  bug.

Second reproduction (`inplace-c1000-comp20`, trial 3):
- The very FIRST `onApplicationStart()` in the new JVM failed (request #1, start #1), 66ms
  in, on the first query: `Datasource repro could not be found`. It was not caused by an
  earlier failure in that JVM.
- 23,286 starts, 23,286 failures after that. The app config showed `repro` as the default
  and in `this.datasources`.
- Timing matched the clean trials (first start at 86–116ms with 14–25 pseudo-constructors
  in flight). The restart before it was a clean graceful stop (no SIGKILL).
- An in-place JVM restart is enough to trigger it; Docker container restarts are not
  required.
- The 4 TRANSIENTs were CF-4232120. Total so far: 2 hits in 74 restarts.
- `inplace-c1000-comp20-b`: 0 hits in 20. The TRANSIENT 500s were "The ClientScope service is not available" during the startup window (CF-4232120 also logged), not datasource errors. The shutdown-time "Could not locate" error appeared in the old JVM before trials 10, 16 and 18. 2 restarts needed SIGKILL. The baseline forensics (healthy heap dump) is in `trial-01-baseline-forensics/`. 20-component total: 1 hit in 30 (0.03, 95% CI 0.006–0.17). Overall: 2 hits in 94 restarts.
- `inplace-c1000-comp20-c`: 0 hits in 50. TRANSIENT errors after the restart were serializeJSON (CF-4232120, 11 trials). Errors in the OLD JVM during shutdown: "Could not locate app_DsnRepro_repro" (trials 3, 13, 16) and, once, a NullPointerException in `ApplicationScope.getApplicationSettings()` returning null (trial 22, ~130ms after "Stopping server"). 13/50 restarts needed SIGKILL. 20-component total: 1 hit in 80 (0.0125, 95% CI 0.002–0.07). Overall: 2 hits in 144 restarts.
- `restart-c1000-comp20`: 0 hits in 50 (full container restarts, after the in-place supervisor was removed). The 7 TRANSIENT trials were serializeJSON 503s only (CF-4232120, 1–3 per trial). No "Could not locate" or NPE shutdown errors appeared in the captured trial logs. 20-component total: 1 hit in 130 (0.0077, 95% CI 0.001–0.042). Overall: 2 hits in 194 restarts (95% CI 0.003–0.037).
- `restart-c1000-comp20-b`: 0 hits in 50. All 16 5xx responses were serializeJSON 503s (CF-4232120). No shutdown-time "Could not locate" or NPE errors in the trial logs. 20-component total: 1 hit in 180 (0.0056, 95% CI 0.001–0.031). Overall: 2 hits in 244 restarts (95% CI 0.002–0.029).
- `restart-c1000-comp20-sqlsleep3s`: 0 hits in 20. Start #1 held for ~3.2s in `SELECT SLEEP(3)`, so all 1000 workers queued behind it. The 5xx were serializeJSON only.
- `restart-c1000-comp20-sqlsleep25s`: 0 hits in 20. The 20s request timeout did NOT interrupt start #1: `SLEEP(25)` completed and the start succeeded (no `start.fail` events). Each trial's ~25 TRANSIENT 503s were queued requests that hit "The request has exceeded the allowable time limit Tag: CFQUERY" at their own query after waiting. So this did not exercise a failed-start path.
- Overall after the SQL-sleep runs: 2 hits in 284 restarts (95% CI 0.002–0.025).
- `restart-c1000-comp20-induce1-before` / `-after`: 0 hits in 40. In every trial, start #1 threw (the single induced 503), start #2 succeeded, and the app served normally. A failed first start under load (before or after the first query) does not, by itself, leave the datasource lookup broken. Other 5xx: serializeJSON only (4 and 7).
- Overall after the induced-failure runs: 2 hits in 324 restarts (95% CI 0.002–0.022).

- Including the smoke runs, there was 1 persistent failure in 24 restart trials at
  concurrency 200. That is far below the production rate, so the load needs escalating
  (see Plan).
- The single TRANSIENT error was a different concurrent-startup failure. A 503 in
  `onRequestStart` came from the probe's `serializeJson()`: "Invalid argument value for
  serializeJSON. The SerializeQuery argument can be a boolean or string type only."
  - This suggests `this.serialization` was briefly half-applied while the application was
    initializing.
  - It came from the instrumentation, not from the blog's code path.

### Earlier checks

- **Smoke run** (2 trials, concurrency 200, no gate): both `CLEAN`.
  - `accepted1s` was about 500–640.
  - `onApplicationStart()` took about 270ms.
- **`first-ok` gate** (1 trial, concurrency 200): `CLEAN`.
- **Induced start failure at concurrency 1**, both `before` and `after` the query:
  - The next request re-ran `onApplicationStart()` and it succeeded.
  - So a failed start alone, without concurrency, does not poison the datasource.

## In-container restarts (removed)

The `inplace-*` runs above restarted only the JVM inside a running container, using a
supervisor script as PID 1 (`--variant inplace`). They showed that a JVM-only restart
triggers the bug (second reproduction), at about the same rate as container restarts. The
supervisor added complexity: graceful stops hung under load and needed a SIGKILL fallback.
It was removed on 2026-12-07; runs since then use container restarts.

## Gotchas

- **Restart is effectively a SIGKILL.** Java runs as PID 7, not PID 1, under the finalized
  startup script, and the script doesn't forward SIGTERM. `docker compose restart -t N`
  waits N seconds, during which the old JVM keeps serving, and then kills it. A Windows
  service restart is a graceful stop, so this is a fidelity gap, although it only affects
  shutdown.
- **The listener opens late.** Undertow only accepts connections after server.log says
  `ColdFusion: application services are now available` (`Starting sql...` runs on
  `pool-2-thread-1` just before it). With this stack, no request can arrive before the SQL
  service has started. That makes H1 ("request before the services start") unlikely here,
  unless production's IIS/Tomcat connector accepts connections earlier.
- **`DataSourceService.getDatasources()` requires admin login**
  (`UnauthenticatedCredentialsException`). `getNames()` lists only server-level
  datasources, and is empty in the baseline. The probes record both; the per-app registry
  is somewhere else.
- **No inline datasource.** Adobe CF doesn't support an inline datasource struct in
  `queryExecute()` (it throws a ClassCastException), so the forensics can't bypass
  registration that way.
- **`server.json` changes need `docker compose build`** because of `FINALIZE_STARTUP`.
  Changes to `REPRO_*` env only need a recreate.
- **MySQL `max_connections` is raised to 2000** (a deviation from the blog). This keeps
  "Too many connections" errors from being counted as hits.
- **The healthcheck is overridden to `echo hello`.** The base image's own healthcheck
  would send a hidden warm-up request after every restart.
