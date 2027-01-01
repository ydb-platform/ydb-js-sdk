import { BitVector, Float32Vector, Int8Vector, Uint8Vector } from '@ydbjs/value/vector'
import { SQL, entityKind, sql } from 'drizzle-orm'
import { type YdbColumn, column } from './columns.js'

let codecs = { float: Float32Vector, int8: Int8Vector, uint8: Uint8Vector, bit: BitVector }

export interface YdbVectorConfig {
	readonly type: keyof typeof codecs
	readonly dimensions: number
}

type Coordinates<Type extends YdbVectorConfig['type']> = Type extends 'float'
	? Float32Array
	: Type extends 'int8'
		? Int8Array
		: Uint8Array

function buildVector<Type extends YdbVectorConfig['type']>(
	name: string | undefined,
	config: YdbVectorConfig & { type: Type }
) {
	let { type, dimensions } = config
	if (
		typeof type !== 'string' ||
		!Object.hasOwn(codecs, type) ||
		!Number.isSafeInteger(dimensions) ||
		dimensions < 1
	) {
		throw new TypeError('Expected a vector type and a positive integer dimension')
	}
	let Codec = codecs[type]
	function checkLength(length: number) {
		if (length !== dimensions)
			throw new RangeError(`Expected ${dimensions} vector coordinates, got ${length}`)
	}
	return column(
		'array vector',
		'String',
		(v: Coordinates<Type>) => {
			checkLength(v.length)
			return new Codec(v)
		},
		(raw) => {
			let vector = Codec.fromBytes(raw as Uint8Array)
			checkLength(vector.dimension)
			return vector.toTypedArray() as Coordinates<Type>
		},
		Object.freeze({ type, dimensions })
	)(name)
}

export function vector<T extends YdbVectorConfig['type']>(
	options: YdbVectorConfig & { type: T }
): ReturnType<typeof buildVector<T>>
export function vector<T extends YdbVectorConfig['type']>(
	name: string,
	options: YdbVectorConfig & { type: T }
): ReturnType<typeof buildVector<T>>
export function vector<T extends YdbVectorConfig['type']>(
	nameOrOptions: string | (YdbVectorConfig & { type: T }),
	options?: YdbVectorConfig & { type: T }
) {
	if (typeof nameOrOptions !== 'string') return buildVector(undefined, nameOrOptions)
	if (!options) throw new TypeError('vector() requires a type and dimensions')
	return buildVector(nameOrOptions, options)
}

export class YdbKnnScore extends SQL<number | null> {
	static override readonly [entityKind] = 'YdbKnnScore'
	readonly vectorColumn: YdbColumn

	constructor(field: YdbColumn, expression: SQL) {
		super(expression.queryChunks)
		this.vectorColumn = field
	}
}

function knn(fn: string) {
	let call = sql.raw('Knn::' + fn)
	return <C extends YdbColumn>(field: C, target: C['_']['data']) => {
		if (!field.vector) throw new TypeError('Expected a YDB vector column')
		return new YdbKnnScore(field, sql`${call}(${field}, ${sql.param(target, field)})`)
	}
}

export let knnCosineDistance = knn('CosineDistance')
export let knnEuclideanDistance = knn('EuclideanDistance')
export let knnManhattanDistance = knn('ManhattanDistance')
export let knnCosineSimilarity = knn('CosineSimilarity')
export let knnInnerProductSimilarity = knn('InnerProductSimilarity')
