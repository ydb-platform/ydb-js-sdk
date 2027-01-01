import { Double, Uint64 } from '@ydbjs/value/primitive'
import { Float32Vector } from '@ydbjs/value/vector'

import type { Parameters } from './filter.js'
import { type Schema, options, positive, quote } from './schema.js'
import type { Mmr } from './types.js'
import { maxCosineSquaredNorm, minCosineSquaredNorm } from './values.js'

type Selection = {
	source: string
	names: readonly string[]
	vector: { field: string; target: string }
	score: string | undefined
	limit: string
	count: number
	mmr: Mmr
}

export function diversify(schema: Schema, params: Parameters, selection: Selection) {
	let { source, names, vector, score, limit, count, mmr } = selection
	options(mmr, ['fetchK', 'lambda'], 'mmr')

	let { fetchK, lambda = 0.5 } = mmr
	if (positive(fetchK, 'mmr.fetchK', 256) < count) {
		throw new RangeError('mmr.fetchK must be at least limit')
	}

	if (!Number.isFinite(lambda) || lambda < 0 || lambda > 1) {
		throw new RangeError('mmr.lambda must be between 0 and 1')
	}

	let poolSize = params.add(new Uint64(BigInt(fetchK)))
	let weight = params.add(new Double(lambda))
	let key = schema.column('id')
	let embedding = schema.column(vector.field)
	let norm = 'Knn::InnerProductSimilarity($hit.v, $hit.v)'
	let valid =
		schema.vectors.get(vector.field)?.vector === Float32Vector
			? `${norm} BETWEEN ${params.add(new Double(minCosineSquaredNorm))} AND ${params.add(new Double(maxCosineSquaredNorm))}`
			: norm + ' > 0'

	let projection = ['m.hit.k AS ' + key]
	if (score) {
		projection.push('m.hit.s AS ' + schema.scoreAlias)
	}
	for (let name of names) {
		projection.push('t.' + schema.column(name))
	}

	let join = names.length ? ` INNER JOIN ${quote(schema.table)} AS t ON t.${key} = m.hit.k` : ''

	// Keep the index-specific ORDER BY and LIMIT together. Only the winners need the
	// requested document columns, read in the same snapshot as the candidate pool.
	return `$top = (
    SELECT ${key}, ${embedding}${score ? ', ' + score + ' AS ' + schema.scoreAlias : ''}
    ${source} LIMIT ${poolSize}
);

$pool = (SELECT AGGREGATE_LIST(AsStruct(
    ${key} AS k, ${embedding} AS v${score ? ', ' + schema.scoreAlias + ' AS s' : ''}
)) FROM $top);
$initial = ListMap($pool, ($hit) -> {
    $v = Ensure($hit.v, COALESCE(${valid}, false), "Invalid MMR vector norm");
    $similarity = Unwrap(Knn::CosineSimilarity(${vector.target}, $v));
    RETURN AsStruct($hit AS hit, $similarity AS relevance, -2.0 AS overlap);
});

$step = ($round, $remaining) -> {
    $score = ($x) -> (IF($round == 0, $x.relevance,
        ${weight} * $x.relevance - (1.0 - ${weight}) * $x.overlap));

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

    $next = IF($round + 1ul == ${limit} OR ${weight} == 1.0, $rest, $updated);
    RETURN (AsStruct($round AS pos, $winner.hit AS hit), ListCollect($next));
};

$start = ListCollect($initial);
$rounds = ListFromRange(0ul, MinOf(${limit}, ListLength($start)));
$chosen = ListFoldMap($rounds, $start, $step);
SELECT ${projection.join(', ')}
FROM AS_TABLE(Unwrap($chosen)) AS m${join}
ORDER BY m.pos`
}
