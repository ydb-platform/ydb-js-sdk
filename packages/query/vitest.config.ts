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
					execArgv: ['--expose-gc', ...temporalExecArgv],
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
					testTimeout: 30000,
					globalSetup: '../../vitest.setup.ydb.ts',
				},
			},
		],
	},
})
