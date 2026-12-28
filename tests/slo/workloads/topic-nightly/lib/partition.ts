import assert from 'node:assert/strict'

export let partitions = 24
export let writers = 4
export let windowSize = 2048
export let drainMs = 25_000
export let consumer = 'nightly'
let messageBytes = 32 * 1024

export function producer(topic: string, partition: number) {
	return `${topic}-${partition}.`
}

export function payload(id: string, sequence: number) {
	let data = Buffer.alloc(messageBytes, id)
	data.writeBigUInt64BE(BigInt(sequence), id.length)
	return data
}

// A redelivery must keep the original offset, even after a gap in YDB offsets.
export class Partition {
	readonly producer: string
	delivered = 0
	duplicates = 0
	committed = 0
	nextOffset = 0n
	#confirmed = 0n
	#runs: { first: number; offset: bigint }[] = []
	#pattern: Buffer

	constructor(topic: string, partition: number) {
		this.producer = producer(topic, partition)
		this.#pattern = Buffer.from(this.producer)
	}

	get ranges() {
		return this.#runs.length
	}

	observe(id: string, bytes: Uint8Array, offset: bigint) {
		assert.equal(id, this.producer, 'Wrong producer')
		assert.equal(bytes.length, messageBytes)

		let data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
		assert(
			data.subarray(0, this.#pattern.length).equals(this.#pattern),
			'Wrong payload identity'
		)
		let sequence = Number(data.readBigUInt64BE(this.#pattern.length))
		assert(sequence > 0, 'Invalid sequence')
		if (sequence <= this.delivered) {
			assert.equal(
				offset,
				this.#offset(sequence),
				`Duplicate publication of ${id} #${sequence}`
			)
			this.duplicates++
			return
		}

		assert.equal(sequence, this.delivered + 1, `Sequence gap on ${id}`)
		assert(offset >= this.nextOffset, `Out-of-order offset on ${id}`)
		if (!this.delivered || offset !== this.nextOffset) {
			assert(this.#runs.length < 10_000, 'Too many offset gaps')
			this.#runs.push({ first: sequence, offset })
		}
		this.delivered = sequence
		this.nextOffset = offset + 1n
		if (offset < this.#confirmed) this.committed = sequence
	}

	confirm(offset: bigint) {
		if (offset <= this.#confirmed) return
		this.#confirmed = offset
		while (this.committed < this.delivered && this.#offset(this.committed + 1) < offset) {
			this.committed++
		}
	}

	#offset(sequence: number) {
		let i = this.#runs.length - 1
		while (this.#runs[i]!.first > sequence) i--
		let run = this.#runs[i]!
		return run.offset + BigInt(sequence - run.first)
	}
}
