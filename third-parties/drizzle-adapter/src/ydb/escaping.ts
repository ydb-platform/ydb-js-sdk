export function escapeName(name: string): string {
	return `\`${name.replace(/\\/g, '\\\\').replace(/`/g, '``')}\``
}

export function escapeString(value: string): string {
	return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\0/g, '\\x00')}'`
}
