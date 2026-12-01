export class TransactionCompletionError extends Error {
	readonly committed = true

	constructor(cause: unknown) {
		super('Transaction committed, but its completion hook failed.', { cause })
		this.name = 'TransactionCompletionError'
	}
}
