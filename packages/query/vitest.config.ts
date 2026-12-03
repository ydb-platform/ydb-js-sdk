import { defineProject } from 'vitest/config'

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
					execArgv: ['--expose-gc', '--harmony-temporal'],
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
					execArgv: ['--harmony-temporal'],
					testTimeout: 30000,
					globalSetup: '../../vitest.setup.ydb.ts',
				},
			},
		],
	},
})
