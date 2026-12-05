import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { topicOptions } from './topic-options.ts'
import { runTopicWorkers } from './topic-workers.ts'

export function topicWorkload(cli: {
	workers: string[]
	setup?: string | undefined
	teardown?: string | undefined
	params: Map<string, Record<string, string>>
}) {
	if (!cli.workers.some((name) => name.startsWith('topic.'))) return
	if (
		cli.setup !== 'topic.setup' ||
		cli.teardown !== 'topic.teardown' ||
		cli.workers.length !== 2 ||
		!cli.workers.includes('topic.write') ||
		!cli.workers.includes('topic.read')
	) {
		throw new Error('Topic requires topic.setup, topic.read, topic.write and topic.teardown')
	}
	let topic = topicOptions({
		...cli.params.get('topic.setup'),
		...cli.params.get('topic.read'),
		...cli.params.get('topic.write'),
	})
	let results: Awaited<ReturnType<typeof runTopicWorkers>> | undefined
	let startedAt = 0
	return {
		options: topic,
		async run(start: Parameters<typeof runTopicWorkers>[0], signal: AbortSignal) {
			startedAt = Date.now()
			results = await runTopicWorkers(start, topic, signal)
		},
		async report(failure: string | undefined) {
			let summary = {
				...results?.read.summary,
				success: failure === undefined && results !== undefined,
				errors: failure ? [failure] : (results?.read.summary?.errors ?? []),
				topic: topic.topic,
				codec: topic.codec,
				rps: topic.rps,
				phase: failure === undefined ? 'complete' : 'failed',
				startedAt: startedAt ? new Date(startedAt).toISOString() : undefined,
				elapsedMs: startedAt ? Date.now() - startedAt : 0,
				reconnects: {
					writer: results?.write.reconnects ?? 0,
					reader: results?.read.reconnects ?? 0,
				},
			}
			let json = JSON.stringify(summary)
			console.info('[topic.result] %s', json)
			let path = process.env['TOPIC_RESULT_FILE']
			if (path) {
				await mkdir(dirname(path), { recursive: true })
				await writeFile(path + '.tmp', json + '\n')
				await rename(path + '.tmp', path)
			}
		},
	}
}
