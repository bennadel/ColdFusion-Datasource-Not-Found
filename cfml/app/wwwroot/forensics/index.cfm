<cfscript>

	// Forensics probe: query via the (identically defined) per-app datasource "repro",
	// plus a snapshot of the datasource registries. Each part is individually guarded.
	// (Adobe CF does not support an inline datasource struct in queryExecute(), so that
	// "bypass registration" probe isn't possible here.)
	report = [
		"appName": getApplicationMetadata().name,
		"thread": createObject( "java", "java.lang.Thread" ).currentThread().getName()
	];

	// Registry snapshot.
	try {

		metadata = getApplicationMetadata();
		report[ "appDatasources" ] = structKeyExists( metadata, "datasources" )
			? structKeyList( metadata.datasources )
			: "(undefined)"
		;

	} catch ( any error ) {

		report[ "appMetaError" ] = "#error.type#: #error.message#";

	}

	try {

		service = createObject( "java", "coldfusion.server.ServiceFactory" ).getDataSourceService();
		report[ "svcClass" ] = isNull( service ) ? "(null)" : service.getClass().getName();

		try {

			report[ "svcDatasources" ] = structKeyList( service.getDatasources() );

		} catch ( any error ) {

			report[ "svcDatasourcesError" ] = "#error.type#: #error.message#";

		}

		try {

			report[ "svcNames" ] = arrayToList( service.getNames() );

		} catch ( any error ) {

			report[ "svcNamesError" ] = "#error.type#: #error.message#";

		}

	} catch ( any error ) {

		report[ "svcError" ] = "#error.type#: #error.message#";

	}

	// Query probe.
	try {

		results = queryExecute( "SELECT @@SESSION.sql_mode AS sqlMode" );
		report[ "queryOk" ] = true;
		report[ "sqlMode" ] = results.sqlMode;

	} catch ( any error ) {

		report[ "queryOk" ] = false;
		report[ "queryErrorType" ] = error.type;
		report[ "queryErrorMessage" ] = error.message;
		report[ "queryErrorDetail" ] = ( error.detail ?: "" );

	}

	cfcontent( type = "application/json; charset=utf-8" );
	writeOutput( serializeJson( report ) );

</cfscript>
