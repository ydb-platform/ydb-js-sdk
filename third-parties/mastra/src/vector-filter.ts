type Predicate = string | { ne: string } | { in: string[] }

type SearchFilter = Record<`meta_${string}`, Predicate> & {
	metadata?: { jsonPath: string; stringEquals: string } | { jsonPath: string; exists: boolean }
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

function predicate(value: unknown): Predicate | { exists: boolean } {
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
		case '$exists':
			if (typeof argument !== 'boolean') {
				throw new TypeError('$exists requires a boolean')
			}
			return { exists: argument }
		default:
			throw new TypeError('Unsupported field operator. Use $eq, $ne, $in or $exists')
	}
}

function checkName(name: string) {
	if (!/^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(name)) {
		throw new TypeError('Expected a simple metadata field name')
	}
}

type BoundFilter = (fields: readonly string[]) => SearchFilter

function bindField(
	jsonPath: string,
	value: unknown,
	deleting: boolean,
	negated: boolean
): BoundFilter {
	checkName(jsonPath)
	let condition = predicate(value)

	if (typeof condition !== 'string' && 'exists' in condition) {
		if (deleting) {
			throw new TypeError('Cannot delete by metadata existence')
		}

		return () => ({ metadata: { jsonPath, exists: condition.exists } })
	}

	function equals(stringEquals: string): SearchFilter {
		return { metadata: { jsonPath, stringEquals } }
	}

	return (fields) => {
		if (fields.includes(jsonPath)) {
			return { [`meta_${jsonPath}`]: condition }
		}

		// A typo in an absent JSON key must never turn a negative predicate into a table wipe.
		if (deleting && (negated || (typeof condition !== 'string' && 'ne' in condition))) {
			throw new TypeError('Negative deletion filters require declared metadata fields')
		}

		if (typeof condition === 'string') {
			return equals(condition)
		}

		if ('in' in condition) {
			return { $or: condition.in.map(equals) }
		}

		return { $not: equals(condition.ne) }
	}
}

/** Snapshot predicates before the schema RPC, then resolve physical columns or JSON members. */
export function bindFilter(filter: unknown, operation: 'query' | 'delete' = 'query'): BoundFilter {
	let remaining = 4096

	function visit(input: unknown, depth: number, negated: boolean): BoundFilter {
		if (--remaining < 0) {
			throw new RangeError('Metadata filter exceeds 4096 nodes')
		}

		if (depth >= 32) {
			throw new RangeError('Filters support at most 32 nested conditions')
		}

		let terms = entries(input).map(([name, value]): BoundFilter => {
			if (name === '$and' || name === '$or') {
				let branches = list(value, name, (branch) => visit(branch, depth + 1, negated))

				return (fields) => {
					let conditions = branches.map((branch) => branch(fields))

					return name === '$and' ? { $and: conditions } : { $or: conditions }
				}
			}

			if (name === '$not') {
				let child = visit(value, depth + 1, true)

				return (fields) => ({ $not: child(fields) })
			}

			return bindField(name, value, operation === 'delete', negated)
		})

		if (terms.length === 1) {
			return terms[0]!
		}

		return (fields) => ({ $and: terms.map((term) => term(fields)) })
	}

	return visit(filter, 0, false)
}

export function bindGroup(filter: unknown) {
	let group: Record<`meta_${string}`, string> = Object.create(null)
	let names: string[] = []

	for (let [name, value] of entries(filter)) {
		checkName(name)
		let condition = predicate(value)
		if (typeof condition !== 'string') {
			throw new TypeError('deleteFilter requires a flat group of string equalities')
		}

		names.push(name)
		group[`meta_${name}`] = condition
	}

	return (fields: readonly string[]) => {
		if (names.some((name) => !fields.includes(name))) {
			throw new TypeError('deleteFilter requires declared metadata fields')
		}

		return group
	}
}
