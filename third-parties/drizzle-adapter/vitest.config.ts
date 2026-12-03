import { defineProject } from 'vitest/config'
import { temporalExecArgv } from '../../vitest.temporal.ts'

export default defineProject({
	test: {
		projects: [
			{
				test: {
					name: {
						label: 'uni',
						color: 'yellow',
					},
					include: ['src/**/*.test.ts'],
					environment: 'node',
					execArgv: temporalExecArgv,
				},
			},
			{
				test: {
					name: {
						label: 'int',
						color: 'blue',
					},
					include: ['tests/**/*.test.ts'],
					environment: 'node',
					execArgv: temporalExecArgv,
					globalSetup: '../../vitest.setup.ydb.ts',
					testTimeout: 60000,
					hookTimeout: 30000,
					maxConcurrency: 1,
				},
			},
		],
	},
})
