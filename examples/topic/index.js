import { Driver } from '@ydbjs/core'
import { query } from '@ydbjs/query'
import { topic } from '@ydbjs/topic'

let cs = process.env.YDB_CONNECTION_STRING || 'grpc://localhost:2136/local'
let topicPath = process.env.YDB_TOPIC || 'demo-topic'
let signal = AbortSignal.timeout(30_000)
let driver = new Driver(cs)
let client = topic(driver)
try {
	await driver.ready(signal)
	console.log('Connected to', cs)

	let writer = client.createWriter({ topic: topicPath, producer: 'demo-producer' })
	try {
		writer.write(new TextEncoder().encode('hello'))
		writer.write(new TextEncoder().encode('transaction input'))
		await writer.flush(signal)
	} finally {
		await writer.close()
	}

	let reader = client.createReader({ topic: topicPath, consumer: 'demo-consumer' })
	try {
		for await (let batch of reader.read({ limit: 1, signal })) {
			console.log('read batch size:', batch.length)
			await reader.commit(batch)
			break
		}
	} finally {
		await reader.close()
	}

	let sql = query(driver)
	try {
		await sql.begin({ signal }, async (tx, attemptSignal) => {
			let txReader = client.createTxReader(tx, {
				topic: topicPath,
				consumer: 'demo-consumer',
			})
			for await (let batch of txReader.read({ limit: 1, signal: attemptSignal })) {
				console.log('transactional batch size:', batch.length)
				break
			}
			let txWriter = client.createTxWriter(tx, { topic: topicPath, producer: 'tx-producer' })
			txWriter.write(new TextEncoder().encode('in tx'))
		})
	} finally {
		await sql.close()
	}
} finally {
	driver.close()
}
console.log('Done')
