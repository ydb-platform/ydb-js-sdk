import type { Filter } from '@ydbjs/search'
import type { JsonType, Utf8Type } from '@ydbjs/value/primitive'

type SearchFilter = Filter<Record<`meta_${string}`, Utf8Type> & { metadata: JsonType }>
type Predicate = string | { ne: string } | { in: string[] } | { exists: boolean }
type BoundFilter = (fields: readonly string[]) => SearchFilter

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

function resolve(
	members: [string, Predicate][],
	fields: readonly string[],
	terms: SearchFilter[],
	deleting: boolean,
	negated: boolean
): SearchFilter {
	let result: SearchFilter = {}
	let metadata: Record<string, string | { exists: boolean }> = Object.create(null)

	for (let [name, condition] of members) {
		// Literal keys may coincide with the reserved jsonPath comparison syntax.
		let path = name === 'jsonPath' ? '"jsonPath"' : name

		if (typeof condition !== 'string' && 'exists' in condition) {
			metadata[path] = condition
			continue
		}

		if (fields.includes(name)) {
			result[`meta_${name}`] = condition
			continue
		}

		// A typo in an absent JSON key must never turn a negative predicate into a table wipe.
		if (deleting && (negated || (typeof condition !== 'string' && 'ne' in condition))) {
			throw new TypeError('Negative deletion filters require declared metadata fields')
		}

		if (typeof condition === 'string') {
			metadata[path] = condition
		} else if ('in' in condition) {
			terms.push({ $or: condition.in.map((value) => ({ metadata: { [path]: value } })) })
		} else {
			terms.push({ $not: { metadata: { [path]: condition.ne } } })
		}
	}

	if (Object.keys(metadata).length) result.metadata = metadata

	if (terms.length === 1) return Object.assign(result, terms[0])
	if (terms.length > 1) result.$and = terms

	return result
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

		let members: [string, Predicate][] = []
		let groups: BoundFilter[] = []

		for (let [name, value] of entries(input)) {
			if (name === '$and' || name === '$or') {
				let branches = list(value, name, (branch) => visit(branch, depth + 1, negated))

				groups.push((fields) => {
					let conditions = branches.map((branch) => branch(fields))
					return name === '$and' ? { $and: conditions } : { $or: conditions }
				})
			} else if (name === '$not') {
				let child = visit(value, depth + 1, true)

				groups.push((fields) => ({ $not: child(fields) }))
			} else {
				checkName(name)
				let condition = predicate(value)
				if (
					operation === 'delete' &&
					typeof condition !== 'string' &&
					'exists' in condition
				) {
					throw new TypeError('Cannot delete by metadata existence')
				}

				members.push([name, condition])
			}
		}

		return (fields) => {
			let terms = groups.map((group) => group(fields))

			return resolve(members, fields, terms, operation === 'delete', negated)
		}
	}

	return visit(filter, 0, false)
}

// Memory discovers indexes by prefix. Only its canonical names and exact cleanup
// predicates may bypass the opt-in budget for atomic application deletions.
export function memoryCleanup(indexName: string, filter: unknown) {
	let match = /^memory_(messages|observations)(?:_([1-9][0-9]{0,4}))?$/.exec(indexName)
	if (!match) return

	let messages = match[1] === 'messages'
	let dimension = match[2] ? Number(match[2]) : 1536
	if ((!messages && !match[2]) || (messages && match[2] === '1536') || dimension > 16384) {
		return
	}

	let terms = entries(filter)
	if (terms.length !== 1) return
	let [name, value] = terms[0]!

	if (name !== 'thread_id' && !(messages && name === 'message_id')) return

	let condition = predicate(value)
	if (name === 'thread_id') {
		if (typeof value !== 'string' || !value.trim()) return
	} else if (
		typeof condition === 'string' ||
		!('in' in condition) ||
		condition.in.some((id) => !id.trim())
	) {
		return
	}

	return {
		dimension,
		bind: (fields: readonly string[]) => resolve([[name, condition]], fields, [], true, false),
	}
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
