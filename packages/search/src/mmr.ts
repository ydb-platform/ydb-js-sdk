import { type Fragment, fragment, identifier, join } from '@ydbjs/query'
import { Double, Uint64 } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import { type Schema, options, positive } from './schema.js'
import type { Mmr } from './types.js'
import { maxCosineSquaredNorm, minCosineSquaredNorm } from './values.js'

type Selection = {
	source: Fragment
	names: readonly string[]
	field: string
	score: Fragment | undefined
	limit: Uint64
	count: number
	mmr: Mmr
}

export function diversify(schema: Schema, selection: Selection) {
	let { source, names, field, score, limit, count, mmr } = selection
	options(mmr, ['fetchK', 'lambda'], 'mmr')

	let { fetchK, lambda = 0.5 } = mmr
	if (positive(fetchK, 'mmr.fetchK', 256) < count) {
		throw new RangeError('mmr.fetchK must be at least limit')
	}

	if (!Number.isFinite(lambda) || lambda < 0 || lambda > 1) {
		throw new RangeError('mmr.lambda must be between 0 and 1')
	}

	let poolSize = new Uint64(BigInt(fetchK))
	let weight = new Double(lambda)

	// YQL compares tuples in declaration order, including for MMR ties.
	let columns = schema.columnList(schema.primaryKey)
	let composite = schema.primaryKey.length > 1
	let key = composite ? fragment`AsTuple(${columns})` : columns

	let embedding = schema.column(field)
	let norm = fragment`Knn::InnerProductSimilarity($hit.v, $hit.v)`
	let valid =
		schema.vectors.get(field)?.vector === Float32Vector
			? fragment`${norm} BETWEEN ${new Double(minCosineSquaredNorm)} AND ${new Double(maxCosineSquaredNorm)}`
			: fragment`${norm} > 0`

	let projection: Fragment[] = []
	let matches: Fragment[] = []

	for (let [i, name] of schema.primaryKey.entries()) {
		let column = schema.column(name)
		let member = composite ? fragment`m.hit.k.${identifier(String(i))}` : fragment`m.hit.k`

		projection.push(fragment`${member} AS ${column}`)

		if (names.length) {
			matches.push(fragment`t.${column} = ${member}`)
		}
	}

	if (score) {
		projection.push(fragment`m.hit.s AS ${schema.scoreAlias}`)
	}

	for (let name of names) {
		projection.push(fragment`t.${schema.column(name)}`)
	}

	let lookup = matches.length
		? fragment` INNER JOIN ${schema.tableId} AS t ON ${join(matches, ' AND ')}`
		: fragment``

	// Keep the index-specific ORDER BY and LIMIT together. Only the winners need the
	// requested document columns, read in the same snapshot as the candidate pool.
	return fragment`$weight = ${weight};
$limit = ${limit};
$top = (
    SELECT ${columns}, ${embedding}${score ? fragment`, ${score} AS ${schema.scoreAlias}` : fragment``}
    ${source} LIMIT ${poolSize}
);

$pool = (SELECT AGGREGATE_LIST(AsStruct(
    ${key} AS k, ${embedding} AS v${score ? fragment`, ${schema.scoreAlias} AS s` : fragment``}
)) FROM $top);
$initial = ListMap($pool, ($hit) -> {
    $v = Ensure($hit.v, COALESCE(${valid}, false), "Invalid MMR vector norm");
    $similarity = Unwrap(Knn::CosineSimilarity($target, $v));
    RETURN AsStruct($hit AS hit, $similarity AS relevance, -2.0 AS overlap);
});

$step = ($round, $remaining) -> {
    $score = ($x) -> (IF($round == 0, $x.relevance,
        $weight * $x.relevance - (1.0 - $weight) * $x.overlap));

    $better = ($x, $best) -> {
        $tie = $score($x) == $score($best) AND $x.hit.k < $best.hit.k;
        RETURN IF($score($x) > $score($best) OR $tie, $x, $best);
    };
    $winner = Unwrap(ListFold1($remaining, ($x) -> ($x), $better));

    $rest = ListFilter($remaining, ($x) -> ($x.hit.k != $winner.hit.k));
    $updated = ListMap($rest, ($x) -> {
        $cos = Unwrap(Knn::CosineSimilarity($x.hit.v, $winner.hit.v));
        RETURN ReplaceMember($x, "overlap", MaxOf($x.overlap, $cos));
    });

    $next = IF($round + 1ul == $limit OR $weight == 1.0, $rest, $updated);
    RETURN (AsStruct($round AS pos, $winner.hit AS hit), ListCollect($next));
};

$start = ListCollect($initial);
$rounds = ListFromRange(0ul, MinOf($limit, ListLength($start)));
$chosen = ListFoldMap($rounds, $start, $step);
SELECT ${join(projection, ', ')}
FROM AS_TABLE(Unwrap($chosen)) AS m${lookup}
ORDER BY m.pos`
}
