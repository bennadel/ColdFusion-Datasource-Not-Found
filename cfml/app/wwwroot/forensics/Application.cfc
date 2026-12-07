component {

	// Forensics app: a DIFFERENT application name with an IDENTICAL per-application
	// datasource definition (same datasource name). Used only while the main app is in a
	// persistent failure state, to determine whether the broken state is per-application
	// or server-wide. Deliberately has no onApplicationStart() query.

	this.name = "DsnReproForensics";
	this.applicationTimeout = createTimeSpan( 0, 0, 10, 0 );
	this.sessionManagement = false;
	this.setClientCookies = false;
	this.searchImplicitScopes = false;
	this.serialization = {
		preserveCaseForStructKey: true,
		preserveCaseForQueryColumn: true
	};

	this.datasource = "repro";
	this.datasources = {
		"#this.datasource#": {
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
			delete: true,
			insert: true,
			select: true,
			update: true,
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
			pooling: true,
			login_timeout: 30,
			timeout: 1200,
			interval: 420
		}
	};

	cfsetting( requestTimeout = 60 );

}
