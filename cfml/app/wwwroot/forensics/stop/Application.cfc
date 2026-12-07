component {

	// CAUTION: This uses the SAME application name as the main app ("DsnRepro") so that the
	// index.cfm in this folder can call applicationStop() on it. Use ONLY as the LAST step
	// of the forensics sequence (it is a candidate recovery, and it changes state).
	// --
	// Note: it has no onApplicationStart(). If the main application is NOT currently
	// running, a request here will start it WITHOUT the main onApplicationStart() logic.
	// The index.cfm stops the application immediately afterward in any case.

	this.name = "DsnRepro";
	this.applicationTimeout = createTimeSpan( 2, 0, 0, 0 );
	this.sessionManagement = false;
	this.setClientCookies = false;

}
