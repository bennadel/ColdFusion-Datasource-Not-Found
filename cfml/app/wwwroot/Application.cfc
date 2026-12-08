component {

	// This Application.cfc mirrors the parts of the bennadel.com Application.cfc that are
	// relevant to the "datasource not found" issue: the per-application datasource is
	// defined in the pseudo-constructor (this.datasources), and onApplicationStart() runs
	// a query against the default datasource very early in its execution.
	// --
	// Everything prefixed with "REPRO" (environment variables) or "probe" is test-harness
	// instrumentation; it is NOT part of the blog's structure.

	// Instrumentation: log entry into the pseudo-constructor (rate-limited in "min" mode).
	probe( "pc.enter" );

	cfsetting( requestTimeout = envNumber( "REPRO_REQUEST_TIMEOUT", 20 ) );
	cfsetting( showDebugOutput = false );

	// Define application settings (same as the blog).
	this.name = "DsnRepro";
	this.applicationTimeout = createTimeSpan( 2, 0, 0, 0 );
	this.sessionManagement =  false;
	this.setClientCookies = false;
	this.searchImplicitScopes = false;
	this.serialization = {
		preserveCaseForStructKey: true,
		preserveCaseForQueryColumn: true
	};
	this.passArrayByReference = true;
	this.compileExtForInclude = "html";
	this.scriptProtect = "none";
	this.blockedExtForFileUpload = "*";
	this.inMemoryFileSystem = {
		enabled: true,
		size: 30, // MB in size.
	};

	// Define the server mappings (same shape as the blog).
	this.wwwRoot = getDirectoryFromPath( getCurrentTemplatePath() );
	this.appRoot = "#this.wwwRoot#..";
	this.mappings = [
		"/": this.appRoot,
		"/core": "#this.appRoot#/core",
	];

	// Define the datasources and default datasource.
	// --
	// Control C1 (REPRO_DSN_MODE=server) uses a SERVER-LEVEL datasource baked into the
	// image via CFConfig, and defines NO per-application datasources.
	if ( envString( "REPRO_DSN_MODE", "app" ) == "server" ) {

		this.datasource = "repro_server";

	} else {

		this.datasource = "repro";
		this.datasources = {
			// CAUTION: The datasource names in this struct are CASE-SENSITIVE and need to
			// be quoted (same note as the blog).
			"#this.datasource#": buildMySqlDatasource()
		};

	}

	probe( "pc.exit" );

	// ---
	// LIFE-CYCLE METHODS.
	// ---

	/**
	* I get called once when the application is being bootstrapped.
	*/
	public void function onApplicationStart() {

		// Counts every onApplicationStart() invocation within this JVM (survives failed
		// starts, since it's not stored in the application scope).
		var startNumber = jvmCounter( "repro.startCount" ).incrementAndGet();

		probe( "start.enter", { "startNumber": startNumber }, true );

		try {

			sleep( envNumber( "REPRO_START_SLEEP_BEFORE_MS", 0 ) );

			// Mirror the blog, which instantiates the Injector and Logger components (cold
			// CFC compilation under load) before it runs the datasource assertion.
			var componentCount = envNumber( "REPRO_START_COMPONENTS", 1 );

			for ( var i = 1 ; i <= componentCount ; i++ ) {

				new core.Widget( i );

			}

			var induceCount = envNumber( "REPRO_INDUCE_START_FAILURES", 0 );
			var induceAt = envString( "REPRO_INDUCE_START_FAILURES_AT", "before" );

			if ( ( startNumber <= induceCount ) && ( induceAt == "before" ) ) {

				throw(
					type = "Repro.InducedStartFailure",
					message = "Induced onApplicationStart failure ###startNumber# (before query)."
				);

			}

			// Slow first query: a MySQL SLEEP() through the per-application datasource. It
			// holds the start (and a live JDBC connection) open while the load piles in.
			// Only the first N starts per JVM sleep, so a sleep longer than the request
			// timeout causes failed start(s) followed by normal ones (not a self-inflicted
			// permanent failure).
			var sqlSleepMs = envNumber( "REPRO_START_SQL_SLEEP_MS", 0 );

			if ( sqlSleepMs && ( startNumber <= envNumber( "REPRO_START_SQL_SLEEP_STARTS", 1 ) ) ) {

				probe( "start.sqlSleep.enter", { "startNumber": startNumber, "ms": sqlSleepMs }, true );
				queryExecute(
					"SELECT SLEEP( :seconds ) AS slept",
					{
						seconds: { value: ( sqlSleepMs / 1000 ), cfsqltype: "decimal", scale: 3 }
					}
				);
				probe( "start.sqlSleep.exit", { "startNumber": startNumber }, true );

			}

			// Make sure that critical datasource settings are in place (same as the blog).
			assertDatasourceSettings();

			if ( ( startNumber <= induceCount ) && ( induceAt == "after" ) ) {

				throw(
					type = "Repro.InducedStartFailure",
					message = "Induced onApplicationStart failure ###startNumber# (after query)."
				);

			}

			sleep( envNumber( "REPRO_START_SLEEP_AFTER_MS", 0 ) );

			application.bootId = getBootId();
			application.startNumber = startNumber;
			application.startedAt = now();

			probe( "start.exit", { "startNumber": startNumber }, true );

		} catch ( any error ) {

			probe(
				"start.fail",
				{
					"startNumber": startNumber,
					"type": ( error.type ?: "" ),
					"message": ( error.message ?: "" ),
					"detail": ( error.detail ?: "" ),
					// CAUTION: Docker splits log lines over 16KB, so keep this compact: the
					// top of the trace plus the "Caused by" section.
					"stackTop": left( ( error.stackTrace ?: "" ), 2500 ),
					"causedBy": extractCausedBy( error.stackTrace ?: "" ),
					"dsn": dsnSnapshot()
				},
				true
			);
			rethrow;

		}

	}


	/**
	* I initialize the request.
	*/
	public void function onRequestStart( required string script ) {

		probe( "req.start", { "hasStartedAt": structKeyExists( application, "startedAt" ) } );

	}


	/**
	* I handle uncaught errors within the application.
	*/
	public void function onError(
		required any exception,
		string eventName = ""
		) {

		var error = ( exception.rootCause ?: exception.cause ?: exception );
		var errorType = toString( error.type ?: "" );
		var errorMessage = toString( error.message ?: "" );
		// Only include the (more expensive) datasource snapshot for the first N errors
		// within this JVM. Under load, there can be thousands of errors.
		var errorNumber = jvmCounter( "repro.errorCount" ).incrementAndGet();
		var data = {
			"event": eventName,
			"errorNumber": errorNumber,
			"type": errorType,
			"message": errorMessage
		};

		if ( errorNumber <= 50 ) {

			data[ "detail" ] = toString( error.detail ?: "" );
			data[ "dsn" ] = dsnSnapshot();

		}

		probe( "error", data, ( errorNumber <= 200 ) );

		// Self-healing guard (REPRO_GUARD=on): once the application fails to start with the
		// "datasource could not be found" error, it never recovers on its own. Stop the
		// application so that the next request runs a fresh onApplicationStart().
		if (
			( envString( "REPRO_GUARD", "off" ) == "on" ) &&
			( eventName == "onApplicationStart" ) &&
			findNoCase( "could not be found", errorMessage )
			) {

			var guardNumber = jvmCounter( "repro.guardCount" ).incrementAndGet();

			probe( "guard.fire", { "guardNumber": guardNumber }, ( guardNumber <= 200 ) );

			try {

				applicationStop();
				probe( "guard.stopped", { "guardNumber": guardNumber }, ( guardNumber <= 200 ) );

			} catch ( any stopError ) {

				probe(
					"guard.error",
					{
						"guardNumber": guardNumber,
						"type": toString( stopError.type ?: "" ),
						"message": toString( stopError.message ?: "" )
					},
					true
				);

			}

		}

		cfheader( statusCode = 503 );
		cfheader( name = "X-Repro-Boot", value = getBootId() );
		cfheader( name = "X-Repro-Event", value = eventName );
		cfheader( name = "X-Repro-Error-Type", value = headerSafe( errorType ) );
		cfheader( name = "X-Repro-Error-Msg", value = headerSafe( errorMessage ) );
		writeOutput( "<h1> DsnRepro Is Temporarily Unavailable </h1>" );
		writeOutput( "<p> #encodeForHtml( errorType )#: #encodeForHtml( errorMessage )# </p>" );

	}

	// ---
	// PRIVATE METHODS.
	// ---

	/**
	* I assert that the database and default datasource are running with the core required
	* settings. Same as the blog: Phase 1 is the query that fails in production.
	*/
	private void function assertDatasourceSettings() {

		// Phase 1: validate WRITE mode.
		var results = queryExecute( "SELECT @@SESSION.sql_mode AS sqlMode" );
		var sqlMode = results.sqlMode;

		if (
			! sqlMode.findNoCase( "STRICT_TRANS_TABLES" ) &&
			! sqlMode.findNoCase( "STRICT_ALL_TABLES" )
			) {

			throw(
				type = "Datasource.DangerousWriteMode",
				message = "MySQL isn't running in strict mode."
			);

		}

		// Phase 2: validate READ mode (only applies to per-application datasources).
		if ( ! structKeyExists( this, "datasources" ) ) {

			return;

		}

		var defaultDatasource = this.datasources[ this.datasource ];

		if (
			defaultDatasource.disable_clob ||
			defaultDatasource.disable_blob
			) {

			throw(
				type = "Datasource.DangerousReadMode",
				message = "Datasource has disabled large object support."
			);

		}

	}


	/**
	* I build the settings object for the MySQL datasource. Same struct as the blog, except
	* that the connection values are hard-coded (no config object).
	*/
	private struct function buildMySqlDatasource() {

		return {
			username: "root",
			password: "password",
			driver: "MySQL",
			class: "com.mysql.cj.jdbc.Driver",
			url: (
				"jdbc:mysql://mysql:3306/repro" &
				"?allowMultiQueries=true" &
				"&characterEncoding=UTF-8" &
				"&serverTimezone=UTC" &
				"&connectionTimeZone=UTC" &
				"&preserveInstants=false" &
				"&tinyInt1isBit=false" &
				"&useConfigs=maxPerformance"
			),

			// Allowed SQL commands.
			delete: true,
			insert: true,
			select: true,
			update: true,

			// Disallowed SQL commands.
			alter: false,
			create: false,
			drop: false,
			grant: false,
			revoke: false,
			storedproc: false,

			disable_autogenkeys: false,

			disable_clob: false,
			buffer: 0,

			disable_blob: false,
			blob_buffer: 0,

			// Connection pooling.
			pooling: true,
			login_timeout: 30,
			timeout: 1200,
			interval: 420
		};

	}

	// ---
	// INSTRUMENTATION METHODS (test harness only).
	// ---

	/**
	* I return a snapshot of the datasources as seen by the application metadata and by the
	* server's DataSourceService. Every lookup is individually guarded.
	*
	* CAUTION: The DataSourceService method names are internal / undocumented APIs. Any
	* failure is captured in the snapshot rather than thrown.
	*/
	private struct function dsnSnapshot() {

		var snapshot = [:];

		try {

			var metadata = getApplicationMetadata();

			snapshot[ "appDefault" ] = toString( metadata.datasource ?: "(undefined)" );
			snapshot[ "appDatasources" ] = structKeyExists( metadata, "datasources" )
				? structKeyList( metadata.datasources )
				: "(undefined)"
			;

		} catch ( any error ) {

			snapshot[ "appMetaError" ] = "#error.type#: #error.message#";

		}

		try {

			var service = createObject( "java", "coldfusion.server.ServiceFactory" )
				.getDataSourceService()
			;

			if ( isNull( service ) ) {

				snapshot[ "svc" ] = "(null)";
				return snapshot;

			}

			snapshot[ "svcClass" ] = service.getClass().getName();
			snapshot[ "svcIdentity" ] = createObject( "java", "java.lang.System" ).identityHashCode( service );

			try {

				snapshot[ "svcDatasources" ] = structKeyList( service.getDatasources() );

			} catch ( any error ) {

				snapshot[ "svcDatasourcesError" ] = "#error.type#: #error.message#";

			}

			try {

				snapshot[ "svcNames" ] = arrayToList( service.getNames() );

			} catch ( any error ) {

				snapshot[ "svcNamesError" ] = "#error.type#: #error.message#";

			}

		} catch ( any error ) {

			snapshot[ "svcError" ] = "#error.type#: #error.message#";

		}

		return snapshot;

	}


	/**
	* I return the last "Caused by:" section of the given Java stack trace (or "").
	*/
	private string function extractCausedBy( required string stackTrace ) {

		var position = stackTrace.findNoCase( "Caused by:" );
		var lastPosition = 0;

		while ( position ) {

			lastPosition = position;
			position = stackTrace.findNoCase( "Caused by:", ( position + 1 ) );

		}

		return lastPosition
			? stackTrace.mid( lastPosition, 2500 )
			: ""
		;

	}


	/**
	* I serialize simple values and (nested) structs to JSON without serializeJson() (see
	* CF-4232120). All simple values are emitted as JSON strings, except booleans.
	*/
	private string function toJson( required any value ) {

		if ( isStruct( value ) ) {

			var parts = [];

			for ( var key in value ) {

				parts.append( toJson( toString( key ) ) & ":" & toJson( value[ key ] ) );

			}

			return "{" & parts.toList( "," ) & "}";

		}

		if ( isBoolean( value ) && ! isNumeric( value ) && ( ( value == "true" ) || ( value == "false" ) ) ) {

			return ( value ? "true" : "false" );

		}

		var text = toString( value );

		text = replace( text, "\", "\\", "all" );
		text = replace( text, """", "\""", "all" );
		text = replace( text, chr( 13 ), "\r", "all" );
		text = replace( text, chr( 10 ), "\n", "all" );
		text = replace( text, chr( 9 ), "\t", "all" );
		text = reReplace( text, "[\x00-\x1F]", " ", "all" );

		return """" & text & """";

	}


	/**
	* I return the numeric environment variable, or the fallback.
	*/
	private numeric function envNumber(
		required string name,
		required numeric fallback
		) {

		var value = envString( name, "" );

		return isNumeric( value )
			? val( value )
			: fallback
		;

	}


	/**
	* I return the environment variable, or the fallback.
	*/
	private string function envString(
		required string name,
		required string fallback
		) {

		return ( server.system.environment[ name ] ?: fallback );

	}


	/**
	* I return a unique ID for the current JVM (its start time). This is deterministic and
	* race-free, unlike a lazily-created UUID in the server scope.
	*/
	private string function getBootId() {

		return toString(
			createObject( "java", "java.lang.management.ManagementFactory" )
				.getRuntimeMXBean()
				.getStartTime()
		);

	}


	/**
	* I make the given value safe for use in an HTTP header.
	*/
	private string function headerSafe( required string value ) {

		return left( reReplace( value, "[\r\n\t]+", " ", "all" ), 300 );

	}


	/**
	* I return a JVM-wide AtomicLong for the given name. The counter is stored in the Java
	* system properties (a Hashtable) using putIfAbsent(), which is atomic. This avoids any
	* dependency on the CFML server / application scopes, which are part of what's being
	* tested.
	*/
	private any function jvmCounter( required string name ) {

		var properties = createObject( "java", "java.lang.System" ).getProperties();
		var counter = properties.get( name );

		if ( isNull( counter ) ) {

			properties.putIfAbsent(
				name,
				createObject( "java", "java.util.concurrent.atomic.AtomicLong" ).init( 0 )
			);
			counter = properties.get( name );

		}

		return counter;

	}


	/**
	* I write an instrumentation event to standard out as a single "REPRO {json}" line
	* (collected via docker logs). In "min" mode, non-critical events are limited to the
	* first 400 per JVM. Critical events (always=true) are always written unless "off".
	*/
	private void function probe(
		required string phase,
		struct data = {},
		boolean always = false
		) {

		var mode = envString( "REPRO_LOG", "min" );

		if ( mode == "off" ) {

			return;

		}

		if (
			! always &&
			( mode == "min" ) &&
			( jvmCounter( "repro.probeCount" ).incrementAndGet() > 400 )
			) {

			return;

		}

		var system = createObject( "java", "java.lang.System" );

		if ( ! structKeyExists( request, "reproId" ) ) {

			request.reproId = jvmCounter( "repro.requestId" ).incrementAndGet();

		}

		var event = [
			"ts": toString( system.currentTimeMillis() ),
			"ns": toString( system.nanoTime() ),
			"thread": createObject( "java", "java.lang.Thread" ).currentThread().getName(),
			"boot": getBootId(),
			"req": toString( request.reproId ),
			"phase": phase
		];

		structAppend( event, data );

		// CAUTION: Not using serializeJson() here. It can throw transiently during concurrent
		// application initialization in CF 2025 (CF-4232120), which would make the
		// instrumentation itself a source of errors.
		system.out.println( "REPRO " & toJson( event ) );

	}

}
