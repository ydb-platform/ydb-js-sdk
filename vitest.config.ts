import { type TestUserConfig, configDefaults, defineConfig } from 'vitest/config'

let reporters: TestUserConfig['reporters'] = configDefaults.reporters
if (process.env.CI === 'true') {
	let junit = {
		outputFile: '.vitest/junit/output.xml',
		addFileAttribute: true,
		includeConsoleOutput: false,
	}
	reporters = ['default', 'github-actions', ['junit', junit]]
}

// The standalone transport requires native Promise.withResolvers; legacy SDK packages support Node 20.
let unsupportedTransport = typeof Promise.withResolvers === 'function' ? [] : ['packages/grpc/**']

export default defineConfig({
	test: {
		reporters,
		execArgv: ['--expose-gc'],
		vmMemoryLimit: '300Mb',
		projects: [
			{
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
					exclude: unsupportedTransport,
					environment: 'node',
					execArgv: ['--expose-gc'],
					benchmark: {
						include: [
							'packages/*/src/**/*.bench.ts',
							'third-parties/*/src/**/*.bench.ts',
						],
					},
				},
			},
			{
				test: {
					name: {
						label: 'int',
						color: 'blue',
					},
					include: [
						'packages/*/tests/**/*.test.ts',
						'third-parties/*/tests/**/*.test.ts',
					],
					exclude: unsupportedTransport,
					environment: 'node',
					execArgv: ['--expose-gc'],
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
				test: {
					name: {
						label: 'e2e',
						color: 'magenta',
					},
					include: ['e2e/**/*.test.ts'],
					environment: 'node',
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
			// Public v6 imports execute dist. Include compiled JS so its source maps
			// contribute to the same TS files as direct source imports in unit tests.
			include: [
				'packages/*/{src,dist}/**/*.{ts,js}',
				'third-parties/*/{src,dist}/**/*.{ts,js}',
			],
			excludeAfterRemap: true,
			exclude: [
				'packages/api/{src,dist}/gen/**',
				'**/*.d.ts',
				'**/*.test.{ts,js}',
				'**/*.bench.{ts,js}',
				'**/*.fixtures.{ts,js}',
			],
		},
	},
})
