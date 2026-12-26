let component = /[a-zA-Z_][a-zA-Z0-9_$]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/
let path = new RegExp(`^(?:${component.source})(?:\\.(?:${component.source}))*$`)

function validatePath(value: unknown): asserts value is string {
	if (
		typeof value !== 'string' ||
		!value.isWellFormed() ||
		/\p{Cc}/u.test(value) ||
		!path.test(value)
	) {
		throw new TypeError('Expected a relative JSON path such as tenant.id or "tenant.id"')
	}
}

/** Validate a JSON member predicate before doing other work, such as requesting embeddings. */
export function jsonEquals(jsonPath: string, eq: string) {
	validatePath(jsonPath)

	if (typeof eq !== 'string' || !eq.isWellFormed()) {
		throw new TypeError('Expected a string for JSON member equality')
	}

	return { jsonPath, eq }
}

// YQL requires a literal path. Allow only member access, never JSONPath expressions.
export function jsonMemberPath(
	value: unknown,
	mode: 'scalar' | 'exists' | 'string' = 'scalar'
): string {
	validatePath(value)

	let member = '$.' + escJsonPathKey(value)

	if (mode === 'scalar') {
		return `'${member}'`
	}

	let predicate = mode === 'string' ? ' ? (@ == $expected)' : ''

	return `'strict ${member}${predicate}'`
}

export function escJsonPathKey(value: string): string {
	// JSONPath is parsed after YQL has unescaped the surrounding string literal.
	return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replaceAll('\0', '\\x00')
}
