import type { CommitTransactionResponse } from '@ydbjs/api/query'
import type { DriverIdentity } from '@ydbjs/core'

/** A commit position in the database's logical order. */
export class VirtualTimestamp {
	readonly planStep: bigint
	readonly txId: bigint
	readonly #driver: DriverIdentity

	constructor(
		value: NonNullable<CommitTransactionResponse['commitTimestamp']>,
		driver: DriverIdentity
	) {
		this.planStep = value.planStep
		this.txId = value.txId
		this.#driver = driver
		Object.freeze(this)
	}

	/** Compare two commit positions obtained through the same Driver. */
	compare(other: VirtualTimestamp): number {
		if (!(other instanceof VirtualTimestamp) || this.#driver !== other.#driver) {
			throw new Error('VirtualTimestamp values must come from the same Driver')
		}
		if (this.planStep !== other.planStep) return this.planStep < other.planStep ? -1 : 1
		if (this.txId !== other.txId) return this.txId < other.txId ? -1 : 1
		return 0
	}
}
