import { join } from 'node:path'
import { type TestUserConfig, configDefaults, defineConfig } from 'vitest/config'

let execArgv = ['--expose-gc', '--harmony-temporal']

let reporters: TestUserConfig['reporters'] = configDefaults.reporters
if (process.env.CI === 'true') {
	let junit = {
		outputFile: '.vitest/junit/output.xml',
		addFileAttribute: true,
		includeConsoleOutput: false,
	}
	reporters = [...configDefaults.reporters, ['junit', junit]]
}

// Workspace tests run before the build. Adapters only export dist, so resolve their source here.
let resolve = {
	conditions: ['development'],
	alias: {
		'@ydbjs/auth-yandex-cloud': join(
			import.meta.dirname,
			'third-parties/auth-yandex-cloud/src/index.ts'
		),
		'@ydbjs/langchain': join(import.meta.dirname, 'third-parties/langchain/src/index.ts'),
	},
}

export default defineConfig({
	resolve,
	test: {
		reporters,
		execArgv,
		vmMemoryLimit: '300Mb',
		projects: [
			{
				resolve,
				test: {
					name: {
						label: 'uni',
						color: 'yellow',
					},
					include: [
						'packages/*/src/**/*.test.ts',
						'third-parties/*/src/**/*.test.ts',
						'tests/slo/lib/**/*.test.ts',
					],
					environment: 'node',
					setupFiles: ['./vitest.setup.runtime.ts'],
					execArgv,
					benchmark: {
						include: [
							'packages/*/src/**/*.bench.ts',
							'third-parties/*/src/**/*.bench.ts',
						],
					},
				},
			},
			{
				resolve,
				test: {
					name: {
						label: 'int',
						color: 'blue',
					},
					include: [
						'packages/*/tests/**/*.test.ts',
						'third-parties/*/tests/**/*.test.ts',
						'packages/grpc/interop/**/*.test.ts',
					],
					environment: 'node',
					setupFiles: ['./vitest.setup.runtime.ts'],
					execArgv,
					globalSetup: './vitest.setup.ydb.ts',
					testTimeout: 60000,
					hookTimeout: 30000,
					benchmark: {
						include: [
							'packages/*/tests/**/*.bench.ts',
							'third-parties/*/tests/**/*.bench.ts',
						],
					},
				},
			},
			{
				resolve,
				test: {
					name: {
						label: 'e2e',
						color: 'magenta',
					},
					include: ['e2e/**/*.test.ts'],
					environment: 'node',
					execArgv,
					setupFiles: ['./vitest.setup.runtime.ts'],
					globalSetup: './vitest.setup.ydb.ts',
					testTimeout: 60000,
					hookTimeout: 30000,
					maxConcurrency: 1,
					benchmark: {
						include: ['e2e/**/*.bench.ts'],
					},
				},
			},
		],
		passWithNoTests: true,
		coverage: {
			provider: 'v8',
			reporter: ['text', 'lcovonly', 'html'],
			reportsDirectory: './coverage',
			include: ['packages/*/src/**/*.ts', 'third-parties/*/src/**/*.ts'],
			exclude: [
				'packages/api/src/gen/**',
				'**/coverage/**',
				'**/tests/**',
				'**/dist/**',
				'**/vitest.*',
				'**/*.test.ts',
				'**/*.bench.ts',
				// Test scaffolding — fakes/harnesses, not product code.
				'**/*.fixtures.ts',
			],
		},
	},
})
