#!/usr/bin/env node
// Trial orchestrator for the "datasource not found after restart under load" repro.
// Runs on the HOST (Node 18+, no dependencies). See README.md for usage.
//
// One trial:
//   1. Precondition: the server answers a sequential request with 200 (skipped in streak
//      mode after a hit, so that failed boots chain into each other).
//   2. Start load inside the "load" container. After the warm phase, restart ColdFusion.
//   3. Load continues through the outage and for --after-ms past the first response.
//   4. Quiet period, then 10 sequential "verdict" requests.
//   5. Classify: CLEAN | TRANSIENT | PERSISTENT | PERSISTENT_OTHER | OTHER.
//      PERSISTENT is re-checked after 60s of no traffic -> PERSISTENT_CONFIRMED.
//      A "could not be found" start failure in the new JVM that did NOT end PERSISTENT is
//      SELF_HEALED (a later start succeeded, e.g. via REPRO_GUARD) or DSN_START_FAIL_OTHER.
//   --short-circuit true: stop the load as soon as the new JVM's onApplicationStart()
//      succeeds, then do a short verdict (a successful first start has never broken later).

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve( path.dirname( fileURLToPath( import.meta.url ) ), ".." );
const BASE_URL = "http://127.0.0.1:8090";
const SERVER_LOG = "$LIB_DIR/serverHome/WEB-INF/cfusion/logs/server.log";
const NEO_GLOB = "$LIB_DIR/serverHome/WEB-INF/cfusion/lib/neo-*.xml";

// ---
// CONFIGURATION.
// ---

const args = parseArgs( process.argv.slice( 2 ) );
const opts = {
	label: ( args.label ?? "baseline" ),
	trials: int( args.trials, 20 ),
	concurrency: int( args.concurrency, 500 ),
	variant: ( args.variant ?? "restart" ), // restart | kill | recreate
	// CAUTION: Java is NOT PID 1 in the finalized CommandBox container (PID 1 is the shell
	// startup script, which does not forward SIGTERM), so "docker compose restart" always
	// waits this many seconds and then SIGKILLs. The old JVM keeps serving the load in the
	// meantime. Lower values just make trials faster.
	stopTimeout: String( int( args[ "stop-timeout" ], 10 ) ),
	gate: ( args.gate ?? "none" ), // none | first-ok | ready-log
	readyPattern: ( args[ "ready-pattern" ] ?? "application services are now available|ColdFusion started" ),
	warmMs: int( args[ "warm-ms" ], 3000 ),
	afterMs: int( args[ "after-ms" ], 20000 ),
	quietMs: int( args[ "quiet-ms" ], 5000 ),
	verdictCount: int( args[ "verdict-count" ], 10 ),
	confirmWaitMs: int( args[ "confirm-wait-ms" ], 60000 ),
	stopOnHit: ( args[ "stop-on-hit" ] !== "false" ),
	streak: ( args.streak === "true" ),
	skipSetup: ( args[ "skip-setup" ] === "true" ),
	// On any PERSISTENT* verdict, run bin/forensics.sh (thread dumps, heap dump, recovery
	// steps) BEFORE anything restarts. Also captures one healthy-JVM baseline per run.
	forensics: ( args.forensics !== "false" ),
	heap: ( args.heap !== "false" ),
	// Short-circuit: follow the new JVM's REPRO events live. As soon as an
	// onApplicationStart() succeeds (with no "could not be found" start failure before it),
	// stop the load and do a short verdict. A "could not be found" start failure keeps the
	// full trial (load for --after-ms, full verdict, confirmation, forensics).
	shortCircuit: ( args[ "short-circuit" ] === "true" ),
	shortQuietMs: int( args[ "short-quiet-ms" ], 1000 ),
	shortVerdictCount: int( args[ "short-verdict-count" ], 2 )
};

// Verdicts that count as a hit (the "could not be found" start failure happened).
const HIT_VERDICTS = [ "PERSISTENT", "PERSISTENT_CONFIRMED", "PERSISTENT_OTHER", "SELF_HEALED", "DSN_START_FAIL_OTHER" ];
// Verdicts that stop the run (with --stop-on-hit).
const STOP_VERDICTS = [ "PERSISTENT_CONFIRMED", "SELF_HEALED", "DSN_START_FAIL_OTHER" ];

if ( opts.streak ) {

	// Streak mode keeps restarting through failures.
	opts.stopOnHit = false;

}

const runId = `${ new Date().toISOString().replace( /[:.]/g, "-" ) }-${ opts.label }`;
const runDir = path.join( ROOT, "results", runId );
const containerRunDir = `/results/${ runId }`;

fs.mkdirSync( runDir, { recursive: true } );
writeJson( "config.json", {
	opts,
	env: Object.fromEntries( Object.entries( process.env ).filter( ( [ key ] ) => /^(REPRO_|COMPOSE_)/.test( key ) ) )
});

log( `Run directory: ${ runDir }` );
log( `Options: ${ JSON.stringify( opts ) }` );

// ---
// MAIN.
// ---

if ( ! opts.skipSetup ) {

	await setup();

}

const tally = {};
const trials = [];
let previousWasHit = false;
let currentStreak = 0;
let longestStreak = 0;
let baselineCaptured = false;

for ( let n = 1 ; n <= opts.trials ; n++ ) {

	const trial = await runTrial( n );

	trials.push( trial );
	tally[ trial.verdict ] = ( ( tally[ trial.verdict ] ?? 0 ) + 1 );

	const isHit = HIT_VERDICTS.includes( trial.verdict );

	currentStreak = isHit ? ( currentStreak + 1 ) : 0;
	longestStreak = Math.max( longestStreak, currentStreak );
	previousWasHit = isHit;

	log(
		`Trial ${ pad( n ) }: ${ trial.verdict.padEnd( 22 ) } ` +
		`accepted1s=${ trial.load?.accepted1s ?? "?" } ` +
		`post=${ JSON.stringify( trial.load?.responses?.post ?? {} ) } ` +
		`verdict=${ trial.verdictSummary }` +
		( trial.shortCircuitMs ? ` short=${ trial.shortCircuitMs }ms` : "" ) +
		( trial.guard ? ` guard=${ JSON.stringify( trial.guard ) }` : "" )
	);

	if ( STOP_VERDICTS.includes( trial.verdict ) && opts.stopOnHit ) {

		log( `${ trial.verdict } hit. Stopping.` );
		log( opts.forensics
			? "Forensics already ran (its recovery steps may have recovered the server)."
			: "Next: ./bin/forensics.sh (BEFORE restarting anything)."
		);
		break;

	}

}

const summary = summarize();

writeJson( "summary.json", summary );
log( `Summary: ${ JSON.stringify( summary, null, 2 ) }` );

// ---
// TRIAL.
// ---

/**
* I run one trial and return its record.
*/
async function runTrial( n ) {

	const prefix = `trial-${ pad( n ) }`;
	const trial = { n, startedAt: new Date().toISOString() };

	// Precondition.
	if ( ! ( opts.streak && previousWasHit ) ) {

		const healthy = await waitHealthy( 5000 );

		if ( ! healthy ) {

			log( `Trial ${ pad( n ) }: server not healthy before trial; doing an UNLOADED recovery restart.` );
			await compose( [ "restart", "-t", "30", "cfml" ] );

			if ( ! await waitHealthy( 300000 ) ) {

				trial.verdict = "OTHER";
				trial.note = "Server did not become healthy after an unloaded recovery restart.";
				appendTrial( trial );
				return trial;

			}

		}

	}

	// Boot ID of the JVM that is about to be restarted (its events are ignored).
	trial.oldBoot = ( await probeRequest( 10000 ) ).boot;
	trial.neoBefore = await neoChecksums();

	const readyBaseline = ( opts.gate === "ready-log" )
		? await countServerLog( opts.readyPattern )
		: null
	;
	const releaseFile = path.join( runDir, `${ prefix }-release` );
	const loadArgs = [
		"exec", "-T", "load", "node", "/load/load.mjs",
		"--target", "http://cfml:8080",
		"--concurrency", String( opts.concurrency ),
		"--warm-ms", String( opts.warmMs ),
		"--after-ms", String( opts.afterMs ),
		"--out", `${ containerRunDir }/${ prefix }-load.ndjson`,
		"--gate", ( opts.gate === "ready-log" ) ? "file" : opts.gate
	];

	if ( opts.gate === "ready-log" ) {

		loadArgs.push( "--gate-file", `${ containerRunDir }/${ prefix }-release` );

	}

	const stopFile = path.join( runDir, `${ prefix }-stop` );

	if ( opts.shortCircuit ) {

		loadArgs.push( "--stop-file", `${ containerRunDir }/${ prefix }-stop` );

	}

	let restartPromise = null;
	let gatePromise = null;
	let follower = null;

	// Live REPRO events from the new JVM (short-circuit mode).
	const onLiveEvent = ( event ) => {

		if ( ! event || ( event.boot === trial.oldBoot ) ) return;

		if ( ( event.phase === "start.fail" ) && /could not be found/i.test( event.message ?? "" ) ) {

			if ( ! trial.liveDsnFailAt ) {

				trial.liveDsnFailAt = Date.now();
				log( `Trial ${ pad( n ) }: LIVE "could not be found" start failure (startNumber=${ event.startNumber }). Running the full trial.` );

			}

		}

		if ( event.phase === "start.exit" ) {

			if ( trial.liveDsnFailAt ) {

				if ( ! trial.liveStartAfterFailAt ) {

					trial.liveStartAfterFailAt = Date.now();
					log( `Trial ${ pad( n ) }: LIVE successful start AFTER the failure (startNumber=${ event.startNumber }).` );

				}

			} else if ( ! trial.shortCircuitAt ) {

				trial.shortCircuitAt = Date.now();
				trial.shortCircuitMs = ( trial.shortCircuitAt - trial.tRestart );
				fs.writeFileSync( stopFile, String( trial.shortCircuitAt ) );

			}

		}

	};

	const loadResult = await runCompose( loadArgs, ( line ) => {

		if ( line.startsWith( "WARM_DONE" ) && ! restartPromise ) {

			trial.tRestart = Date.now();
			restartPromise = restart().then( () => {

				if ( opts.shortCircuit ) {

					follower = followEvents( trial.tRestart - 2000, onLiveEvent );

				}

			});

			if ( opts.gate === "ready-log" ) {

				gatePromise = releaseWhenReady( readyBaseline, releaseFile ).then( ( t ) => {
					trial.tReadyLog = t;
				});

			}

		}

	});

	await restartPromise;
	await gatePromise;
	follower?.stop();

	const summaryLine = loadResult.lines.find( ( line ) => line.startsWith( "SUMMARY " ) );

	trial.load = summaryLine
		? JSON.parse( summaryLine.slice( "SUMMARY ".length ) )
		: { error: "No SUMMARY line from load.mjs.", stderr: loadResult.stderr.slice( -2000 ) }
	;

	// Quiet period, then sequential verdict requests (shorter when short-circuited).
	const isShort = !! ( trial.shortCircuitAt && ! trial.liveDsnFailAt );
	const verdictCount = isShort ? opts.shortVerdictCount : opts.verdictCount;

	await sleep( isShort ? opts.shortQuietMs : opts.quietMs );
	trial.verdictResults = await verdictRequests( verdictCount );

	const dsnFailures = trial.verdictResults.filter( ( r ) => ( r.cls === "dsn_not_found" ) ).length;
	const anyFailures = trial.verdictResults.filter( ( r ) => ( r.cls !== "ok" ) ).length;
	const threshold = Math.ceil( verdictCount * 0.9 );
	const post = ( trial.load.responses?.post ?? {} );
	const postErrors = Object.entries( post )
		.filter( ( [ cls ] ) => ( cls !== "ok" ) )
		.reduce( ( sum, [ , count ] ) => ( sum + count ), 0 )
	;

	trial.verdictSummary = `${ verdictCount - anyFailures }/${ verdictCount } ok (dsn=${ dsnFailures })`;

	if ( ! trial.load.outageSeen || ! trial.load.tFirstResponse ) {

		trial.verdict = "OTHER";
		trial.note = "Load never observed the outage and/or a response from the new JVM.";

	} else if ( dsnFailures >= threshold ) {

		trial.verdict = "PERSISTENT";

	} else if ( anyFailures >= threshold ) {

		trial.verdict = "PERSISTENT_OTHER";

	} else if ( anyFailures > 0 ) {

		trial.verdict = "OTHER";
		trial.note = "Verdict requests were partially failing.";

	} else if ( postErrors > 0 ) {

		trial.verdict = ( post.dsn_not_found ? "TRANSIENT_DSN" : "TRANSIENT" );

	} else {

		trial.verdict = "CLEAN";

	}

	// Persistence confirmation: no traffic for 60s, then re-check.
	if ( trial.verdict === "PERSISTENT" ) {

		await sleep( opts.confirmWaitMs );
		trial.confirmResults = await verdictRequests( 5 );

		if ( trial.confirmResults.filter( ( r ) => ( r.cls === "dsn_not_found" ) ).length >= 4 ) {

			trial.verdict = "PERSISTENT_CONFIRMED";

		}

	}

	trial.neoAfter = await neoChecksums();
	trial.neoChanged = ( JSON.stringify( trial.neoBefore ) !== JSON.stringify( trial.neoAfter ) );

	// Capture ColdFusion's stdout (including the REPRO probe events) since the restart.
	if ( trial.tRestart ) {

		const logs = await compose(
			[ "logs", "--no-color", "--no-log-prefix", "--timestamps", "--since", new Date( trial.tRestart - 2000 ).toISOString(), "cfml" ],
			{ quiet: true }
		);
		// Lines look like: "<docker ts> [INFO] <ts> runwar.context - REPRO {json}".
		const events = logs.stdout
			.split( "\n" )
			.map( ( line ) => line.match( /REPRO (\{.*\})\s*$/ )?.[ 1 ] )
			.filter( Boolean )
		;

		fs.writeFileSync( path.join( runDir, `${ prefix }-cfml.log` ), logs.stdout );
		fs.writeFileSync( path.join( runDir, `${ prefix }-events.ndjson` ), events.join( "\n" ) + "\n" );
		trial.firstStartEvents = events
			.map( safeJson )
			.filter( ( e ) => e && /^start\./.test( e.phase ) )
			.slice( 0, 5 )
		;

		// Hit detection from the new JVM's events: a "could not be found" start failure.
		// With the guard on, a later successful start means the guard healed it.
		const newEvents = events
			.map( safeJson )
			.filter( ( e ) => e && ( e.boot !== trial.oldBoot ) )
		;
		const firstDsnFail = newEvents.findIndex( ( e ) => ( e.phase === "start.fail" ) && /could not be found/i.test( e.message ?? "" ) );
		const guardEvents = newEvents.filter( ( e ) => /^guard\./.test( e.phase ) );

		if ( guardEvents.length ) {

			trial.guard = {
				fire: guardEvents.filter( ( e ) => ( e.phase === "guard.fire" ) ).length,
				stopped: guardEvents.filter( ( e ) => ( e.phase === "guard.stopped" ) ).length,
				error: guardEvents.filter( ( e ) => ( e.phase === "guard.error" ) ).length
			};

		}

		if ( firstDsnFail >= 0 ) {

			trial.dsnStartFail = true;
			trial.startExitAfterDsnFail = newEvents.slice( firstDsnFail ).some( ( e ) => ( e.phase === "start.exit" ) );

			if ( ! trial.verdict.startsWith( "PERSISTENT" ) ) {

				trial.preEventVerdict = trial.verdict;
				trial.verdict = trial.startExitAfterDsnFail
					? "SELF_HEALED"
					: "DSN_START_FAIL_OTHER"
				;

			}

		}

	}

	// Forensics on a live hit (must happen before the next trial's recovery restart).
	if ( opts.forensics && trial.verdict.startsWith( "PERSISTENT" ) ) {

		trial.forensics = await runForensics( `${ prefix }-forensics`, false );

	} else if ( opts.forensics && ( trial.verdict === "CLEAN" ) && ! baselineCaptured ) {

		// One healthy-JVM capture per run, for comparison with a broken one.
		baselineCaptured = true;
		trial.baselineForensics = await runForensics( `${ prefix }-baseline-forensics`, true );

	}

	appendTrial( trial );

	return trial;

}

// ---
// HELPERS.

/**
* I run bin/forensics.sh into the given run sub-directory and report which recovery step
* (if any) brought the main app back.
*/
async function runForensics( dirName, baseline ) {

	const outDir = path.join( runDir, dirName );
	const scriptArgs = [ path.join( ROOT, "bin", "forensics.sh" ), "--out", outDir ];

	if ( baseline ) scriptArgs.push( "--baseline" );
	if ( ! opts.heap ) scriptArgs.push( "--no-heap" );

	log( `Forensics${ baseline ? " (baseline)" : "" }: ${ outDir }` );

	const result = await new Promise( ( resolve ) => {

		const child = spawn( "bash", scriptArgs, { cwd: ROOT, env: process.env } );
		let output = "";

		child.stdout.on( "data", ( chunk ) => ( output += chunk ) );
		child.stderr.on( "data", ( chunk ) => ( output += chunk ) );
		child.on( "close", ( code ) => resolve({ code, output }) );

	});

	fs.mkdirSync( outDir, { recursive: true } );
	fs.writeFileSync( path.join( outDir, "forensics-output.txt" ), result.output );

	const steps = {};

	for ( const step of [ "01-before", "02-after-forensics-app", "03-after-touch", "04-after-applicationStop" ] ) {

		const file = path.join( outDir, `main-${ step }.txt` );

		if ( fs.existsSync( file ) ) {

			steps[ step ] = ( fs.readFileSync( file, "utf8" ).split( "\n" )[ 0 ] ?? "" ).trim();

		}

	}

	for ( const line of result.output.split( "\n" ).filter( ( l ) => /^(main|forensics default|stop|heap dump|JVM pid)/.test( l ) ) ) {

		log( `  ${ line.slice( 0, 200 ) }` );

	}

	return { dir: dirName, code: result.code, steps };

}
// ---

/**
* I bring the stack up (applying any changed REPRO_* environment), then do one unloaded
* restart so that every trial starts from a warm (previously booted) container.
*/
async function setup() {

	log( "Setup: docker compose up -d (applies REPRO_* env; recreates cfml if it changed)." );
	await compose( [ "up", "-d", "--wait" ] );

	if ( ! await waitHealthy( 300000 ) ) {

		log( "Setup: server did not become healthy. Aborting." );
		process.exit( 1 );

	}

	log( "Setup: one unloaded warm-up restart." );
	await compose( [ "restart", "-t", "30", "cfml" ] );

	if ( ! await waitHealthy( 300000 ) ) {

		log( "Setup: server did not become healthy after the warm-up restart. Aborting." );
		process.exit( 1 );

	}

}


/**
* I restart ColdFusion using the configured variant.
*/
async function restart() {

	switch ( opts.variant ) {
		case "kill":
			await compose( [ "kill", "-s", "KILL", "cfml" ] );
			await compose( [ "start", "cfml" ] );
		break;
		case "recreate":
			await compose( [ "up", "-d", "--force-recreate", "--no-deps", "cfml" ] );
		break;
		default:
			await compose( [ "restart", "-t", opts.stopTimeout, "cfml" ] );
		break;
	}

}


/**
* I poll server.log until the ready pattern appears more times than the baseline, then
* create the release file that un-gates the load workers.
*/
async function releaseWhenReady( baseline, releaseFile ) {

	const deadline = ( Date.now() + 300000 );

	// Give the container a moment to actually go down.
	await sleep( 1000 );

	while ( Date.now() < deadline ) {

		const count = await countServerLog( opts.readyPattern );

		if ( ( count !== null ) && ( count > baseline ) ) {

			fs.writeFileSync( releaseFile, String( Date.now() ) );
			return Date.now();

		}

		await sleep( 250 );

	}

	// Release anyway so that the load script doesn't hang.
	fs.writeFileSync( releaseFile, "timeout" );
	return null;

}


async function countServerLog( pattern ) {

	const result = await compose(
		[ "exec", "-T", "cfml", "sh", "-c", `grep -c -E '${ pattern }' ${ SERVER_LOG } || true` ],
		{ quiet: true }
	);
	const count = parseInt( result.stdout.trim(), 10 );

	return Number.isNaN( count ) ? null : count;

}


async function neoChecksums() {

	const result = await compose(
		[ "exec", "-T", "cfml", "sh", "-c", `md5sum ${ NEO_GLOB } 2>/dev/null || true` ],
		{ quiet: true }
	);

	return Object.fromEntries(
		result.stdout
			.trim()
			.split( "\n" )
			.filter( Boolean )
			.map( ( line ) => {
				const [ sum, file ] = line.trim().split( /\s+/ );
				return [ path.basename( file ?? "" ), sum ];
			})
	);

}


/**
* I make N sequential requests (1s apart) against the host-published port.
*/
async function verdictRequests( count ) {

	const results = [];

	for ( let i = 0 ; i < count ; i++ ) {

		results.push( await probeRequest( 30000 ) );

		if ( i < ( count - 1 ) ) {

			await sleep( 1000 );

		}

	}

	return results;

}


async function probeRequest( timeoutMs ) {

	const t = Date.now();

	try {

		const response = await fetch( `${ BASE_URL }/`, { signal: AbortSignal.timeout( timeoutMs ) } );
		const body = await response.text();
		const result = {
			t,
			ms: ( Date.now() - t ),
			status: response.status,
			boot: response.headers.get( "x-repro-boot" ),
			event: response.headers.get( "x-repro-event" ),
			errorType: response.headers.get( "x-repro-error-type" ),
			errorMsg: response.headers.get( "x-repro-error-msg" ),
			body: ( response.status === 200 ) ? undefined : body.slice( 0, 300 )
		};

		result.cls = classify( result );

		return result;

	} catch ( error ) {

		return { t, ms: ( Date.now() - t ), cls: "conn_error", error: String( error?.cause?.code ?? error?.name ?? error ) };

	}

}


async function waitHealthy( timeoutMs ) {

	const deadline = ( Date.now() + timeoutMs );

	while ( Date.now() < deadline ) {

		const result = await probeRequest( 10000 );

		if ( result.cls === "ok" ) {

			return true;

		}

		await sleep( 1000 );

	}

	return false;

}


// Same classifier as load.mjs.
function classify( result ) {

	if ( result.status === 200 ) return "ok";

	const text = `${ result.errorType ?? "" } ${ result.errorMsg ?? "" } ${ result.body ?? "" }`;

	if ( /datasource/i.test( text ) && /(not found|could not be found|does not exist|not exist)/i.test( text ) ) {

		return "dsn_not_found";

	}

	if ( result.status >= 500 ) return "http5xx";

	return `http${ result.status }`;

}


/**
* I follow the cfml container's stdout (from the given time) and invoke onEvent for each
* parsed REPRO event. Returns { stop }.
*/
function followEvents( sinceMs, onEvent ) {

	const child = spawn(
		"docker",
		[ "compose", "logs", "-f", "--no-color", "--no-log-prefix", "--since", new Date( sinceMs ).toISOString(), "cfml" ],
		{ cwd: ROOT, env: process.env }
	);
	let partial = "";

	child.stdout.on( "data", ( chunk ) => {

		partial += chunk;

		const parts = partial.split( "\n" );

		partial = parts.pop();

		for ( const line of parts ) {

			const json = line.match( /REPRO (\{.*\})\s*$/ )?.[ 1 ];

			if ( json ) {

				onEvent( safeJson( json ) );

			}

		}

	});
	child.stderr.on( "data", () => {} );

	return {
		stop: () => child.kill()
	};

}


/**
* I run a docker compose command to completion (output captured).
*/
function compose( composeArgs, { quiet = false } = {} ) {

	return runCompose( composeArgs, null, quiet );

}


/**
* I run a docker compose command, invoking onLine for each stdout line as it arrives.
*/
function runCompose( composeArgs, onLine, quiet = true ) {

	return new Promise( ( resolve ) => {

		const child = spawn( "docker", [ "compose", ...composeArgs ], { cwd: ROOT, env: process.env } );
		const lines = [];
		let stdout = "";
		let stderr = "";
		let partial = "";

		child.stdout.on( "data", ( chunk ) => {

			stdout += chunk;
			partial += chunk;

			const parts = partial.split( "\n" );

			partial = parts.pop();

			for ( const line of parts ) {

				lines.push( line );
				onLine?.( line );

			}

		});
		child.stderr.on( "data", ( chunk ) => {

			stderr += chunk;

		});
		child.on( "close", ( code ) => {

			if ( partial ) {

				lines.push( partial );
				onLine?.( partial );

			}

			if ( code && ! quiet ) {

				log( `docker compose ${ composeArgs.join( " " ) } exited ${ code }: ${ stderr.trim().slice( -500 ) }` );

			}

			resolve({ code, stdout, stderr, lines });

		});

	});

}


function summarize() {

	const attempts = trials.filter( ( t ) => ( t.verdict !== "OTHER" ) ).length;
	const hits = trials.filter( ( t ) => HIT_VERDICTS.includes( t.verdict ) ).length;

	return {
		runId,
		opts,
		tally,
		attempts,
		hits,
		hitRate: attempts ? ( hits / attempts ) : null,
		hitRate95: wilson( hits, attempts ),
		longestStreak,
		neoChangedInTrials: trials.filter( ( t ) => t.neoChanged ).map( ( t ) => t.n ),
		medianAccepted1s: median( trials.map( ( t ) => t.load?.accepted1s ).filter( Number.isFinite ) )
	};

}


function wilson( hits, n, z = 1.96 ) {

	if ( ! n ) return null;

	const p = ( hits / n );
	const denominator = ( 1 + ( z * z ) / n );
	const center = ( p + ( z * z ) / ( 2 * n ) ) / denominator;
	const margin = ( z * Math.sqrt( ( p * ( 1 - p ) ) / n + ( z * z ) / ( 4 * n * n ) ) ) / denominator;

	return [ round( center - margin ), round( center + margin ) ];

}


function median( values ) {

	if ( ! values.length ) return null;

	const sorted = [ ...values ].sort( ( a, b ) => ( a - b ) );

	return sorted[ Math.floor( sorted.length / 2 ) ];

}


function appendTrial( trial ) {

	fs.appendFileSync( path.join( runDir, "trials.ndjson" ), JSON.stringify( trial ) + "\n" );

}


function writeJson( name, value ) {

	fs.writeFileSync( path.join( runDir, name ), JSON.stringify( value, null, 2 ) + "\n" );

}


function log( message ) {

	console.log( `[${ new Date().toISOString() }] ${ message }` );

}


function safeJson( text ) {

	try {
		return JSON.parse( text );
	} catch {
		return null;
	}

}


function round( value ) {

	return ( Math.round( value * 1000 ) / 1000 );

}


function pad( n ) {

	return String( n ).padStart( 2, "0" );

}


function sleep( ms ) {

	return new Promise( ( resolve ) => setTimeout( resolve, ms ) );

}


function int( value, fallback ) {

	const parsed = parseInt( value, 10 );

	return Number.isNaN( parsed ) ? fallback : parsed;

}


function parseArgs( argv ) {

	const parsed = {};

	for ( let i = 0 ; i < argv.length ; i++ ) {

		if ( argv[ i ].startsWith( "--" ) ) {

			const key = argv[ i ].slice( 2 );
			const next = argv[ i + 1 ];

			if ( ( next === undefined ) || next.startsWith( "--" ) ) {

				parsed[ key ] = "true";

			} else {

				parsed[ key ] = next;
				i++;

			}

		}

	}

	return parsed;

}
