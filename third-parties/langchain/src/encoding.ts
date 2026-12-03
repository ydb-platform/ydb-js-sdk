/**
 * Escape a string for use inside a YQL JSON path literal (e.g. `'$.key'`).
 * JSON path keys cannot be passed as bound parameters in YQL, so escaping is
 * the only option. Not used for regular string values — those must be passed
 * as bound query parameters instead.
 */
export function escJsonPathKey(value: string): string {
	// JSONPath is parsed after YQL has unescaped the surrounding string literal.
	return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replaceAll('\0', '\\x00')
}
