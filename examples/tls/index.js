import assert from 'node:assert/strict'
import fs from 'node:fs'
import { Driver } from '@ydbjs/core'
import { StaticCredentialsProvider } from '@ydbjs/auth/static'
import { DiscoveryServiceDefinition } from '@ydbjs/api/discovery'
import { StatusIds_StatusCode } from '@ydbjs/api/operation'

let cs = process.env.YDB_CONNECTION_STRING
if (!cs) throw new Error('YDB_CONNECTION_STRING is required')

let ca = process.env.YDB_CA ? fs.readFileSync(process.env.YDB_CA) : undefined
let key = process.env.YDB_KEY ? fs.readFileSync(process.env.YDB_KEY) : undefined
let crt = process.env.YDB_CERT ? fs.readFileSync(process.env.YDB_CERT) : undefined

// 1) TLS/mTLS в Driver (custom CA / client cert)
let driver = new Driver(cs, {
	secureOptions: {
		...(ca && { ca }),
		...(key && { key }),
		...(crt && { cert: crt }),
		// servername: 'ydb.example.com', // при необходимости SNI
	},
})

try {
	await driver.ready()
	console.log('Connected to', cs)

	// 2) StaticCredentialsProvider с TLS/mTLS к AuthService
	if (process.env.YDB_USER && process.env.YDB_PASSWORD && process.env.YDB_AUTH_ENDPOINT) {
		let provider = new StaticCredentialsProvider(
			{ username: process.env.YDB_USER, password: process.env.YDB_PASSWORD },
			process.env.YDB_AUTH_ENDPOINT,
			{
				...(ca && { ca }),
				...(key && { key }),
				...(crt && { cert: crt }),
			}
		)

		let driverWithAuth = new Driver(cs, {
			secureOptions: {
				...(ca && { ca }),
				...(key && { key }),
				...(crt && { cert: crt }),
			},
			credentialsProvider: provider,
		})
		try {
			await driverWithAuth.ready()
			console.log('Connected with StaticCredentialsProvider')
		} finally {
			driverWithAuth.close()
		}
	}

	// Проверка Discovery
	let discovery = driver.createClient(DiscoveryServiceDefinition)
	let resp = await discovery.listEndpoints({ database: driver.database })
	assert.equal(resp.operation?.status, StatusIds_StatusCode.SUCCESS)
	console.log('Endpoints status:', resp.operation.status)
} finally {
	driver.close()
}
console.log('Done')
