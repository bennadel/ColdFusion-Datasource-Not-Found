component
	output = false
	hint = "I stand in for the blog's Injector / Logger components (cold CFC compilation and instantiation inside onApplicationStart, before the datasource query)."
	{

	/**
	* I initialize the widget.
	*/
	public void function init( numeric index = 1 ) {

		variables.index = index;
		variables.createdAt = now();

	}

}
