type Predicate = string | { ne: string } | { in: string[] }

type SearchFilter = Record<`meta_${string}`, Predicate> & {
	$and?: SearchFilter[]
	$or?: SearchFilter[]
	$not?: SearchFilter
}

function entries(input: unknown): [string, unknown][] {
	if (
		!input ||
		typeof input !== 'object' ||
		(Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
	) {
		throw new TypeError('Expected a plain metadata filter object')
	}

	let keys = Reflect.ownKeys(input)
	if (!keys.length) {
		throw new TypeError('Expected a non-empty metadata filter')
	}

	// Ignoring an unrepresentable condition could widen a destructive operation.
	return keys.map((key) => {
		let property = Object.getOwnPropertyDescriptor(input, key)
		if (typeof key !== 'string' || !property?.enumerable || !('value' in property)) {
			throw new TypeError(
				'Expected enumerable string keys and data properties in a metadata filter'
			)
		}

		return [key, property.value]
	})
}

function text(value: unknown) {
	if (typeof value !== 'string' || !value.isWellFormed()) {
		throw new TypeError('Metadata filter values must be Unicode strings')
	}

	return value
}

function list<T>(value: unknown, operator: string, convert: (entry: unknown) => T): T[] {
	if (!Array.isArray(value) || !value.length || value.length > 4096) {
		throw new TypeError(`${operator} requires 1 to 4096 entries`)
	}

	if (Reflect.ownKeys(value).length !== value.length + 1) {
		throw new TypeError(`${operator} requires a dense array without extra properties`)
	}

	let result: T[] = []

	for (let i = 0; i < value.length; i++) {
		let property = Object.getOwnPropertyDescriptor(value, i)
		if (!property?.enumerable || !('value' in property)) {
			throw new TypeError(`${operator} requires array elements with data values`)
		}

		result.push(convert(property.value))
	}

	return result
}

function predicate(value: unknown): Predicate {
	if (typeof value === 'string') {
		return text(value)
	}

	let operators = entries(value)
	if (operators.length !== 1) {
		throw new TypeError('Expected one operator per filter field')
	}

	let [operator, argument] = operators[0]!
	switch (operator) {
		case '$eq':
			return text(argument)
		case '$ne':
			return { ne: text(argument) }
		case '$in':
			return { in: list(argument, operator, text) }
		default:
			throw new TypeError('Unsupported field operator. Use $eq, $ne or $in')
	}
}

type CheckFields = readonly string[] | Set<string>

function checkField(name: string, fields: CheckFields) {
	if (fields instanceof Set) {
		if (!/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(name)) {
			throw new TypeError('Expected a declared metadata filter field')
		}

		fields.add(name)
		return
	}

	if (
		!fields.includes(name) ||
		name.startsWith('$') ||
		name.includes('.') ||
		name === '__proto__'
	) {
		throw new TypeError('Expected a declared metadata filter field')
	}
}

export function translateFilter(filter: unknown, fields: CheckFields): SearchFilter {
	let remaining = 4096

	function visit(input: unknown, depth: number): SearchFilter {
		if (--remaining < 0) {
			throw new RangeError('Metadata filter exceeds 4096 nodes')
		}

		if (depth >= 32) {
			throw new RangeError('Filters support at most 32 nested conditions')
		}

		let result: SearchFilter = Object.create(null)

		for (let [name, value] of entries(input)) {
			if (name === '$and' || name === '$or') {
				result[name] = list(value, name, (branch) => {
					return visit(branch, depth + 1)
				})
			} else if (name === '$not') {
				result[name] = visit(value, depth + 1)
			} else {
				checkField(name, fields)
				result[`meta_${name}`] = predicate(value)
			}
		}

		return result
	}

	return visit(filter, 0)
}

export function equalityGroup(
	filter: unknown,
	fields: CheckFields
): Record<`meta_${string}`, string> {
	let result: Record<`meta_${string}`, string> = Object.create(null)

	for (let [name, value] of entries(filter)) {
		checkField(name, fields)
		let condition = predicate(value)
		if (typeof condition !== 'string') {
			throw new TypeError('deleteFilter requires a flat group of string equalities')
		}

		result[`meta_${name}`] = condition
	}

	return result
}

/** Snapshot predicates before the schema RPC. Never evaluate caller input a second time. */
export function bindFilter<T>(
	input: unknown,
	translate: (input: unknown, fields: Set<string>) => T
) {
	let names = new Set<string>()
	let condition = translate(input, names)

	return (fields: readonly string[]) => {
		for (let name of names) {
			checkField(name, fields)
		}

		return condition
	}
}
