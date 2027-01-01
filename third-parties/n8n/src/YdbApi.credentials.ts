import type { ICredentialType, INodeProperties } from 'n8n-workflow'

export class YdbApi implements ICredentialType {
	name = 'ydbApi'
	displayName = 'YDB'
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
			displayName:
				'Use the service account attached to the n8n host. Configure N8N_YDB_METADATA_CONNECTION_STRING on the server and each worker.',
			name: 'metadataNotice',
			type: 'notice',
			displayOptions: { show: { auth: ['metadata'] } },
			default: '',
		},
		{
			displayName: 'Connection String',
			name: 'connectionString',
			displayOptions: { hide: { auth: ['metadata'] } },
			type: 'string',
			default: '',
			placeholder: 'grpcs://host:2135/database',
			required: true,
			description: 'Endpoint and database path. Use grpcs:// for TLS.',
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
			displayOptions: { hide: { auth: ['metadata'] } },
			type: 'string',
			default: '',
			typeOptions: { rows: 4 },
			description: 'Optional CA certificate for a private TLS endpoint',
		},
	]
}
