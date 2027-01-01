type Factory = (name?: string) => unknown

/** Select the codec once when declaring the column, keeping its exact builder type. */
export function withMode<Modes extends Record<string, Factory>, Default extends keyof Modes>(
	defaultMode: Default,
	builders: Modes
) {
	function build<M extends keyof Modes>(options: { mode: M }): ReturnType<Modes[M]>
	function build<M extends keyof Modes>(name: string, options: { mode: M }): ReturnType<Modes[M]>
	function build(name?: string): ReturnType<Modes[Default]>
	function build(nameOrOptions?: string | { mode: string }, options?: { mode: string }) {
		let name: string | undefined
		if (typeof nameOrOptions === 'string') name = nameOrOptions
		else if (options !== undefined) throw new TypeError('Expected a column name before options')
		else options = nameOrOptions
		let mode = options === undefined ? defaultMode : options?.mode
		if (typeof mode !== 'string' || !Object.hasOwn(builders, mode))
			throw new TypeError(`Expected a column mode of ${Object.keys(builders).join(', ')}`)
		return builders[mode]!(name)
	}
	return build
}
