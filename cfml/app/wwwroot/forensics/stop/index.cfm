<cfscript>

	applicationStop();
	cfcontent( type = "application/json; charset=utf-8" );
	writeOutput( serializeJson([ "stopped": true ]) );

</cfscript>
