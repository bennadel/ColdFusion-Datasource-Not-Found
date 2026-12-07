# ColdFusion "Datasource Not Found" Repro

An isolated reproduction harness for an Adobe ColdFusion issue: after a restart under heavy
concurrent (bot) traffic, `onApplicationStart()` fails with "datasource not found" for a
per-application datasource (`this.datasources`), and the failure **persists** until the
service is restarted again, even though `onApplicationStart()` never completed.

The stack mirrors bennadel.com: `ortussolutions/commandbox:jdk21`, `adobe@2025.0.14`,
`FINALIZE_STARTUP` baked into the image, MySQL `8.0.28`. The datasource struct is the
same as the blog's, with the connection values hard-coded.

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
