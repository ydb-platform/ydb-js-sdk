import type { ICredentialType, INodeProperties } from 'n8n-workflow'

export class YdbApi implements ICredentialType {
	name = 'ydbApi'
	displayName = 'YDB'
	icon = 'file:../icons/ydb.svg' as const
	documentationUrl = 'https://ydb.tech/docs/en/reference/ydb-sdk/auth'

	properties: INodeProperties[] = [
		{
			displayName: 'Authentication',
			name: 'auth',
			type: 'options',
			default: 'token',
			options: [
				{ name: 'Access Token', value: 'token' },
				{ name: 'Username and Password', value: 'password' },
				{ name: 'Yandex Cloud Service Account Key', value: 'serviceAccount' },
				{
					name: 'Metadata',
					value: 'metadata',
					description: 'Use the service account attached to the worker',
				},
				{ name: 'Anonymous', value: 'anonymous' },
			],
		},
		{
			displayName: 'Connection String',
			name: 'connectionString',
			type: 'string',
			default: '',
			placeholder: 'grpcs://host:2135/database',
			required: true,
			description: 'Endpoint and database path. Use grpcs:// for TLS.',
		},

		{
			displayName: 'Metadata Endpoint',
			name: 'metadataEndpoint',
			type: 'string',
			default: '',
			displayOptions: { show: { auth: ['metadata'] } },
			description:
				'Optional HTTP or HTTPS URL for the worker’s token service. Leave empty to use the SDK default.',
		},

		{
			displayName: 'Access Token',
			name: 'token',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			displayOptions: { show: { auth: ['token'] } },
		},

		{
			displayName: 'Username',
			name: 'username',
			type: 'string',
			default: '',
			required: true,
			displayOptions: { show: { auth: ['password'] } },
		},
		{
			displayName: 'Password',
			name: 'password',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			displayOptions: { show: { auth: ['password'] } },
		},

		{
			displayName: 'Authorized Key JSON',
			name: 'serviceAccountKey',
			type: 'string',
			default: '',
			typeOptions: { password: true },
			required: true,
			displayOptions: { show: { auth: ['serviceAccount'] } },
		},

		{
			displayName: 'CA Certificate (PEM)',
			name: 'ca',
			type: 'string',
			default: '',
			typeOptions: { rows: 4 },
			description: 'Optional CA certificate for a private TLS endpoint',
		},
	]
}
