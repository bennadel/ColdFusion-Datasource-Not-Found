<cfscript>

	// The "hello world" page. Every URL (via the server.json rewrite) lands here. It runs a
	// trivial query against the default (per-application) datasource.
	results = queryExecute( "SELECT name FROM widget ORDER BY id LIMIT 1" );

	cfheader( name = "X-Repro-Boot", value = application.bootId );
	cfheader( name = "X-Repro-Start", value = application.startNumber );
	cfcontent( type = "application/json; charset=utf-8" );

	writeOutput(
		serializeJson([
			"ok": true,
			"message": results.name,
			"bootId": application.bootId,
			"startNumber": application.startNumber,
			"thread": createObject( "java", "java.lang.Thread" ).currentThread().getName()
		])
	);

</cfscript>
