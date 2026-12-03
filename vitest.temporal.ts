// Node rejects --harmony-temporal in NODE_OPTIONS, so pass it directly to the Vitest workers.
export let temporalExecArgv =
	!process.versions.bun && /^(22|24)\./.test(process.versions.node) ? ['--harmony-temporal'] : []
