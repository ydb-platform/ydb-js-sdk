import { linkSignals } from '@ydbjs/abortable'
import { AccessTokenCredentialsProvider } from '@ydbjs/auth/access-token'
import { AnonymousCredentialsProvider } from '@ydbjs/auth/anonymous'
import { MetadataCredentialsProvider } from '@ydbjs/auth/metadata'
import { StaticCredentialsProvider } from '@ydbjs/auth/static'
import { ServiceAccountCredentialsProvider } from '@ydbjs/auth-yandex-cloud'
import { Driver } from '@ydbjs/core'
import { QueryClient } from '@ydbjs/query'
import type {
	ICredentialDataDecryptedObject,
	ICredentialsDecrypted,
	IExecuteFunctions,
	INodeCredentialTestResult,
	INodeTypeDescription,
} from 'n8n-workflow'

export let ydbNode = {
	version: 1,
	icon: 'file:../icons/ydb.svg',
	credentials: [{ name: 'ydbApi', required: true, testedBy: 'testYdbConnection' }],
} satisfies Pick<INodeTypeDescription, 'version' | 'icon' | 'credentials'>

export let operationTimeoutMs = 30_000

export function linkOperation(
	context: Pick<IExecuteFunctions, 'getExecutionCancelSignal'>,
	caller?: AbortSignal
) {
	return linkSignals(
		context.getExecutionCancelSignal(),
		caller,
		AbortSignal.timeout(operationTimeoutMs)
	)
}

function field(value: unknown, label: string) {
	if (typeof value !== 'string' || !value.trim()) {
		throw new TypeError(`Specify a YDB ${label}.`)
	}

	return value
}

function provider(data: ICredentialDataDecryptedObject, endpoint: string, ca?: string) {
	switch (data.auth) {
		case 'metadata': {
			let tokenUrl = data.metadataEndpoint

			if (tokenUrl === undefined || tokenUrl === '') {
				return new MetadataCredentialsProvider()
			}

			let url = typeof tokenUrl === 'string' && URL.parse(tokenUrl)

			if (
				!url ||
				!['http:', 'https:'].includes(url.protocol) ||
				url.username ||
				url.password
			) {
				throw new TypeError(
					'Metadata Endpoint must be an HTTP or HTTPS URL without embedded credentials.'
				)
			}

			return new MetadataCredentialsProvider({ endpoint: url.href })
		}

		case 'anonymous':
			return new AnonymousCredentialsProvider()

		case 'token':
			return new AccessTokenCredentialsProvider({ token: field(data.token, 'token') })

		case 'password':
			return new StaticCredentialsProvider(
				{
					username: field(data.username, 'username'),
					password: typeof data.password === 'string' ? data.password : '',
				},
				endpoint,
				ca ? { ca } : undefined
			)

		case 'serviceAccount':
			try {
				return new ServiceAccountCredentialsProvider(
					JSON.parse(field(data.serviceAccountKey, 'service account key'))
				)
			} catch {
				throw new TypeError('Provide a valid Yandex Cloud authorized key in JSON format.')
			}

		default:
			throw new TypeError('Select a YDB authentication method.')
	}
}

export function driverSettings(data: ICredentialDataDecryptedObject) {
	let connectionString = field(data.connectionString, 'connection string').trim()
	let url = URL.parse(connectionString)

	if (
		!url ||
		!['grpc:', 'grpcs:'].includes(url.protocol) ||
		!url.hostname ||
		url.username ||
		url.password ||
		url.hash ||
		[...url.searchParams.keys()].some((key) => key !== 'database') ||
		(!(url.pathname && url.pathname !== '/') && !url.searchParams.get('database'))
	) {
		throw new TypeError(
			'Use grpc://host:port/database or grpcs://host:port/database without embedded credentials.'
		)
	}

	let ca = typeof data.ca === 'string' ? data.ca.trim() : ''

	if (ca && url.protocol !== 'grpcs:') {
		throw new TypeError('Use grpcs:// with a CA certificate.')
	}

	return {
		connectionString,
		options: {
			credentialsProvider: provider(data, `${url.protocol}//${url.host}`, ca),
			secureOptions: ca ? { ca } : undefined,
			'ydb.sdk.application': 'n8n',
		},
	}
}

async function open(data: ICredentialDataDecryptedObject, signal: AbortSignal) {
	signal.throwIfAborted()

	let { connectionString, options } = driverSettings(data)
	let driver = new Driver(connectionString, options)

	try {
		await driver.ready(signal)

		return driver
	} catch (error) {
		driver.close()

		throw error
	}
}

export async function connect(
	context: Pick<IExecuteFunctions, 'getCredentials'>,
	signal: AbortSignal
) {
	signal.throwIfAborted()

	return await open(await context.getCredentials('ydbApi'), signal)
}

async function testYdbConnection(
	credential: ICredentialsDecrypted
): Promise<INodeCredentialTestResult> {
	try {
		let signal = AbortSignal.timeout(10_000)
		using driver = await open(credential.data ?? {}, signal)
		await using client = new QueryClient(driver)

		await client.retrySession({ signal }, (session) => session.execute('SELECT 1'))

		return { status: 'OK', message: 'Connected to YDB.' }
	} catch {
		return {
			status: 'Error',
			message:
				'Cannot query YDB. Check the endpoint, database, TLS certificate and credentials.',
		}
	}
}

export let ydbMethods = { credentialTest: { testYdbConnection } }
