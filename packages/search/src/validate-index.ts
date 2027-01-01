import {
	TableIndexDescription_Status as IndexStatus,
	VectorIndexSettings_Metric as Metric,
	type TableIndexDescription,
	FulltextIndexSettings_Tokenizer as Tokenizer,
	VectorIndexSettings_VectorType as VectorType,
} from '@ydbjs/api/table'

import { type Schema, metric, vectorType } from './schema.js'
import type { Index, VectorField } from './types.js'

export function validateIndex(
	schema: Schema,
	name: string,
	index: TableIndexDescription | undefined
) {
	let expected = schema.index(name)

	if (!index || index.status !== IndexStatus.READY) {
		throw new Error(
			`Index "${name}" on "${schema.table}" is ${index ? 'not ready' : 'missing'}.`
		)
	}

	let keys = [...(expected.prefix ?? []), expected.field].map((field) => schema.columnName(field))

	if (
		index.indexColumns.length !== keys.length ||
		keys.some((key, i) => key !== index.indexColumns[i])
	) {
		throw new Error(`Index "${name}" must be on (${keys.join(', ')}).`)
	}

	if (expected.kind === 'vector') {
		validateVector(index, expected, schema.vectors.get(expected.field)!)
	} else {
		validateFulltext(index, expected, schema.columnName(expected.field))
	}
}

function validateVector(
	index: TableIndexDescription,
	expected: Extract<Index, { kind: 'vector' }>,
	field: VectorField
) {
	let tree =
		index.type.case === 'globalVectorKmeansTreeIndex'
			? index.type.value.vectorSettings
			: undefined
	let settings = tree?.settings

	if (!tree || !settings) {
		throw new Error(
			`Index "${index.name}" must be a vector_kmeans_tree index with vector settings.`
		)
	}

	if (tree.autoupdate === false) {
		throw new Error(
			`Index "${index.name}" has autoupdate disabled and can return outdated data.`
		)
	}

	let { parameter, name } = metric(expected)
	if (
		settings.metric === undefined ||
		Metric[settings.metric] !== `${parameter}_${name}`.toUpperCase()
	) {
		throw new Error(`Index "${index.name}" must use ${parameter}=${name}.`)
	}

	if (
		settings.vectorType === undefined ||
		VectorType[settings.vectorType] !== vectorType(field).toUpperCase() ||
		settings.vectorDimension !== field.dimensions
	) {
		throw new Error(
			`Index "${index.name}" must use ${field.dimensions}-dimensional ${vectorType(field)} vectors.`
		)
	}

	if (
		(expected.levels !== undefined && expected.levels !== tree.levels) ||
		(expected.clusters !== undefined && expected.clusters !== tree.clusters)
	) {
		throw new Error(`Index "${index.name}" has incompatible levels or clusters.`)
	}
}

function validateFulltext(
	index: TableIndexDescription,
	expected: Extract<Index, { kind: 'fulltext' }>,
	field: string
) {
	if (index.type.case !== 'globalFulltextRelevanceIndex') {
		throw new Error(`Index "${index.name}" must be a fulltext_relevance index for BM25.`)
	}

	let columns = index.type.value.fulltextSettings?.columns
	let analyzer = columns?.[0]?.analyzers

	if (
		columns?.length !== 1 ||
		columns[0]?.column !== field ||
		analyzer?.tokenizer !== Tokenizer.STANDARD ||
		(analyzer.useFilterLowercase ?? false) !== (expected.lowercase ?? true) ||
		(analyzer.useFilterSnowball ?? false) !== (expected.stemming !== undefined) ||
		(expected.stemming !== undefined && analyzer.language !== expected.stemming) ||
		analyzer.useFilterStopwords ||
		analyzer.useFilterNgram ||
		analyzer.useFilterEdgeNgram ||
		analyzer.useFilterLength ||
		analyzer.useFilterSuperlemmer
	) {
		throw new Error(
			`Index "${index.name}" has incompatible full-text analyzer settings for "${field}".`
		)
	}
}
