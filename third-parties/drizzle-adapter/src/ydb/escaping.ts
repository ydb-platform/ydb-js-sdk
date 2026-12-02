export function escapeName(name: string): string {
	return `\`${name.replace(/\\/g, '\\\\').replace(/`/g, '``')}\``
}

export function escapeString(value: string): string {
	return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replaceAll('\0', '\\x00')}'`
}
