import { defineProject } from 'vitest/config'
import { temporalExecArgv } from '../../vitest.temporal.ts'

export default defineProject({
	test: {
		name: 'value',
		include: ['src/**/*.test.ts'],
		environment: 'node',
		execArgv: temporalExecArgv,
	},
})
