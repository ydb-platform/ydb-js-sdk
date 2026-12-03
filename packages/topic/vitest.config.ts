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
					include: ['./src/**/*.test.ts'],
					environment: 'node',
					execArgv: ['--expose-gc'],
					benchmark: {
						include: ['./src/**/*.bench.ts'],
					},
				},
			},
			{
				test: {
					name: {
						label: 'int',
						color: 'blue',
					},
					include: ['./tests/**/*.test.ts'],
					environment: 'node',
					execArgv: ['--expose-gc'],
					testTimeout: 15000,
					globalSetup: '../../vitest.setup.ydb.ts',
					benchmark: {
						include: ['./tests/**/*.bench.ts'],
					},
				},
			},
		],
	},
})
