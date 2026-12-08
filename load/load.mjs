// Dependency-free load generator for the "datasource not found after restart" repro.
//
// Runs INSIDE the "load" container (compose network) and hammers http://cfml:8080 with N
// concurrent workers, one new TCP connection per request, NO backoff on connection
// errors. It is meant to be running BEFORE ColdFusion is restarted so that the full herd
// lands the instant the listener opens (simulating bot traffic against a restarting
// production server).
//
// Lifecycle (one trial):
//   1. "warm" phase (--warm-ms): load against the currently-running server. Then prints
//      "WARM_DONE <json>" to stdout. bin/trial.mjs restarts ColdFusion on that signal.
//   2. Outage: connection errors begin. Optional gating (--gate) pauses workers here.
//   3. Listener opens: first successful TCP connect after the outage.
//   4. Runs until --after-ms past the first HTTP response after the outage (or --max-ms).
//   5. Prints "SUMMARY <json>" to stdout and exits.
//
// Every HTTP response is written to --out as NDJSON. Connection errors are aggregated
// (counts only), not logged per attempt.
//
// Usage:
//   node /load/load.mjs --out /results/run/trial-01-load.ndjson [--concurrency 500]
//     [--warm-ms 3000] [--after-ms 20000] [--max-ms 300000] [--gate none|first-ok|file]
//     [--gate-file /results/run/release] [--target http://cfml:8080]

import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import { performance } from "node:perf_hooks";

// ---
// CONFIGURATION.
// ---

const args = parseArgs( process.argv.slice( 2 ) );
const target = new URL( args.target ?? "http://cfml:8080" );
const concurrency = int( args.concurrency, 500 );
const warmMs = int( args[ "warm-ms" ], 3000 );
const afterMs = int( args[ "after-ms" ], 20000 );
const maxMs = int( args[ "max-ms" ], 300000 );
const noOutageMs = int( args[ "no-outage-ms" ], 120000 );
const connectTimeoutMs = int( args[ "connect-timeout-ms" ], 500 );
const requestTimeoutMs = int( args[ "request-timeout-ms" ], 60000 );
const gate = ( args.gate ?? "none" );
const gateFile = args[ "gate-file" ];
// Optional early stop: when this file exists, the load ends (bin/trial.mjs creates it once
// the new JVM's first onApplicationStart() has succeeded).
const stopFile = args[ "stop-file" ];
const outPath = args.out;

if ( ! outPath ) {

	console.error( "--out is required." );
	process.exit( 2 );

}

if ( ( gate === "file" ) && ! gateFile ) {

	console.error( "--gate file requires --gate-file." );
	process.exit( 2 );

}

// Bot-like spread of paths. All of them end up in index.cfm via the rewrite rule.
const paths = [ "/", "/index.cfm", "/blog/some-post-slug", "/wp-login.php", "/robots-ish" ];

// ---
// STATE.
// ---

const now = () => ( performance.timeOrigin + performance.now() );
const tStart = now();
let phase = "warm"; // warm -> outage -> post -> done
let warmBoot = null;
let tWarmDone = null;
let tOutage = null;
let tListen = null;
let tFirstResponse = null;
let firstResponse = null;
let firstErrorResponse = null;
let stopping = false;
let paused = false;
let releasedAt = null;
let stoppedEarlyAt = null;

const connErrors = { warm: {}, outage: {}, post: {} };
const responses = { warm: {}, post: {} };
const postMessages = new Map();
const postBoots = new Map();
const connectTimes = []; // Connect timestamps (ms) after the outage began.
let lineBuffer = [];

// Resolve the target host ONCE (and refresh in the background). Per-request DNS lookups
// go through libuv's small thread pool and would throttle the herd. And while the cfml
// container is stopped, Docker's DNS won't resolve its name at all.
let targetIp = await resolveWithRetry( target.hostname );

setInterval(
	async () => {
		try {
			targetIp = ( await dns.lookup( target.hostname ) ).address;
		} catch {
			// Container is down; keep the last known IP.
		}
	},
	1000
).unref();

const agent = new http.Agent({ keepAlive: false, maxSockets: Infinity });

setInterval( flush, 250 ).unref();

// ---
// MAIN.
// ---

const workers = [];

for ( let i = 0 ; i < concurrency ; i++ ) {

	workers.push( worker( i ) );

}

const ticker = setInterval( tick, 25 );

await Promise.all( workers );
clearInterval( ticker );
flush();

const summary = buildSummary();

process.stdout.write( `SUMMARY ${ JSON.stringify( summary ) }\n` );

// ---
// FUNCTIONS.
// ---

/**
* I drive the phase transitions that are time-based.
*/
function tick() {

	const t = now();

	if ( ( phase === "warm" ) && ( ( t - tStart ) >= warmMs ) ) {

		phase = "outage-wait";
		tWarmDone = t;
		process.stdout.write( `WARM_DONE ${ JSON.stringify({ t: tWarmDone, warmBoot }) }\n` );

	}

	if ( ( phase === "outage-wait" ) && ( ( t - tWarmDone ) >= noOutageMs ) ) {

		stopping = true;

	}

	if ( ( phase === "outage" ) && gate === "file" && paused && fs.existsSync( gateFile ) ) {

		paused = false;
		releasedAt = t;

	}

	if ( tFirstResponse && ( ( t - tFirstResponse ) >= afterMs ) ) {

		stopping = true;

	}

	if ( ( t - tStart ) >= maxMs ) {

		stopping = true;

	}

	if ( stopFile && ( phase !== "warm" ) && ! stopping && fs.existsSync( stopFile ) ) {

		stopping = true;
		stoppedEarlyAt = t;

	}

}


/**
* I run one load worker.
*/
async function worker( id ) {

	while ( ! stopping ) {

		// Gating: during the outage, pause all workers ("file") or all but worker 0
		// ("first-ok") until released.
		if ( paused && ! ( ( gate === "first-ok" ) && ( id === 0 ) ) ) {

			await sleep( 5 );
			continue;

		}

		const result = await requestOnce( id );

		if ( result.connError ) {

			onConnError( result );
			// No backoff - just yield to the event loop.
			await new Promise( setImmediate );
			continue;

		}

		onResponse( result );

	}

}


/**
* I record a connection-level error and detect the start of the outage.
*/
function onConnError( result ) {

	// Only a refusal / unreachable / connect-timeout marks the outage. A reset after
	// connecting can happen on a healthy-but-overloaded server.
	const isOutageSignal = /^(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|CONNECT_TIMEOUT|ENOTFOUND|EAI_AGAIN)$/.test( result.connError );

	if ( ( phase === "outage-wait" ) && isOutageSignal ) {

		phase = "outage";
		tOutage = result.tEnd;

		if ( gate !== "none" ) {

			paused = true;

		}

	}

	const bucket = ( phase === "warm" || phase === "outage-wait" ) ? connErrors.warm
		: ( phase === "outage" ) ? connErrors.outage
		: connErrors.post
	;

	bucket[ result.connError ] = ( ( bucket[ result.connError ] ?? 0 ) + 1 );

}


/**
* I record an HTTP response.
*/
function onResponse( result ) {

	const cls = classify( result );
	// A response only counts as "post" if its connection was made AFTER the outage began.
	// Otherwise, it's a straggler from the old JVM.
	const isPost = !! ( tOutage && result.tConnect && ( result.tConnect >= tOutage ) );

	if ( isPost && ( phase === "outage" ) ) {

		phase = "post";
		tFirstResponse = result.tEnd;
		firstResponse = compact( result, cls );

	}

	if ( isPost && paused && ( gate === "first-ok" ) && ( cls === "ok" ) ) {

		paused = false;
		releasedAt = result.tEnd;

	}

	if ( ! isPost && ! warmBoot && result.boot ) {

		warmBoot = result.boot;

	}

	if ( isPost ) {

		if ( ! tListen || ( result.tConnect < tListen ) ) {

			tListen = result.tConnect;

		}

		connectTimes.push( result.tConnect );

	}

	const counts = isPost ? responses.post : responses.warm;

	counts[ cls ] = ( ( counts[ cls ] ?? 0 ) + 1 );

	if ( isPost ) {

		if ( result.boot ) {

			postBoots.set( result.boot, ( ( postBoots.get( result.boot ) ?? 0 ) + 1 ) );

		}

		if ( cls !== "ok" ) {

			const key = `${ result.status } | ${ result.event ?? "" } | ${ result.errorType ?? "" } | ${ result.errorMsg ?? "" }`;

			postMessages.set( key, ( ( postMessages.get( key ) ?? 0 ) + 1 ) );

			if ( ! firstErrorResponse || ( result.tEnd < firstErrorResponse.tEnd ) ) {

				firstErrorResponse = compact( result, cls );

			}

		}

	}

	lineBuffer.push( JSON.stringify({ ...compact( result, cls ), ph: isPost ? "post" : "warm" }) );

}


/**
* I make a single request with a new TCP connection.
*/
function requestOnce( id ) {

	const path = paths[ Math.floor( Math.random() * paths.length ) ];
	const tBegin = now();

	return new Promise( ( resolve ) => {

		let settled = false;
		let tConnect = null;
		let connectTimer = null;
		let requestTimer = null;

		const done = ( value ) => {

			if ( settled ) return;
			settled = true;
			clearTimeout( connectTimer );
			clearTimeout( requestTimer );
			resolve({ id, path, tBegin, tConnect, tEnd: now(), ...value });

		};

		const req = http.request({
			host: targetIp,
			port: ( target.port || 80 ),
			path,
			method: "GET",
			agent,
			headers: {
				Host: target.host,
				Connection: "close",
				"User-Agent": "dsn-repro-load"
			}
		});

		req.on( "socket", ( socket ) => {

			connectTimer = setTimeout( () => req.destroy( codeError( "CONNECT_TIMEOUT" ) ), connectTimeoutMs );

			socket.once( "connect", () => {

				tConnect = now();
				clearTimeout( connectTimer );
				requestTimer = setTimeout( () => req.destroy( codeError( "REQUEST_TIMEOUT" ) ), requestTimeoutMs );

			});

		});

		req.on( "response", ( res ) => {

			let body = "";

			res.setEncoding( "utf8" );
			res.on( "data", ( chunk ) => {
				if ( body.length < 300 ) body += chunk;
			});
			res.on( "end", () => {
				done({
					status: res.statusCode,
					boot: res.headers[ "x-repro-boot" ],
					event: res.headers[ "x-repro-event" ],
					errorType: res.headers[ "x-repro-error-type" ],
					errorMsg: res.headers[ "x-repro-error-msg" ],
					body: body.slice( 0, 300 )
				});
			});
			res.on( "error", ( error ) => done({ connError: errorCode( error, tConnect ) }) );

		});

		req.on( "error", ( error ) => done({ connError: errorCode( error, tConnect ) }) );
		req.end();

	});

}


/**
* I classify an HTTP response.
*/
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
* I return the compact log-line shape of a response.
*/
function compact( result, cls ) {

	return {
		tBegin: Math.round( result.tBegin ),
		tConnect: result.tConnect && Math.round( result.tConnect ),
		tEnd: Math.round( result.tEnd ),
		worker: result.id,
		path: result.path,
		status: result.status,
		cls,
		boot: result.boot,
		event: result.event,
		errorType: result.errorType,
		errorMsg: result.errorMsg,
		body: ( cls === "ok" ) ? undefined : result.body
	};

}


/**
* I build the end-of-trial summary.
*/
function buildSummary() {

	const within = ( ms ) => tListen
		? connectTimes.filter( ( t ) => ( t - tListen ) <= ms ).length
		: 0
	;

	return {
		concurrency,
		gate,
		warmBoot,
		tStart: Math.round( tStart ),
		tWarmDone: tWarmDone && Math.round( tWarmDone ),
		tOutage: tOutage && Math.round( tOutage ),
		tListen: tListen && Math.round( tListen ),
		tFirstResponse: tFirstResponse && Math.round( tFirstResponse ),
		releasedAt: releasedAt && Math.round( releasedAt ),
		stoppedEarlyAt: stoppedEarlyAt && Math.round( stoppedEarlyAt ),
		outageSeen: !! tOutage,
		// Fidelity: how many requests connected right after the listener opened.
		accepted100ms: within( 100 ),
		accepted1s: within( 1000 ),
		connErrors,
		responses,
		postBoots: Object.fromEntries( postBoots ),
		postMessages: Object.fromEntries( [ ...postMessages.entries() ].sort( ( a, b ) => b[ 1 ] - a[ 1 ] ).slice( 0, 15 ) ),
		firstResponse,
		firstErrorResponse
	};

}


function flush() {

	if ( ! lineBuffer.length ) return;

	const chunk = lineBuffer.join( "\n" ) + "\n";

	lineBuffer = [];
	fs.appendFileSync( outPath, chunk );

}


function errorCode( error, tConnect ) {

	const code = ( error?.code ?? error?.message ?? "UNKNOWN" );

	// A reset AFTER connecting is distinct from a refused connection.
	return tConnect ? `${ code }_AFTER_CONNECT` : code;

}


function codeError( code ) {

	const error = new Error( code );

	error.code = code;

	return error;

}


async function resolveWithRetry( hostname ) {

	for ( let i = 0 ; i < 600 ; i++ ) {

		try {

			return ( await dns.lookup( hostname ) ).address;

		} catch {

			await sleep( 100 );

		}

	}

	throw new Error( `Could not resolve ${ hostname }.` );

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
