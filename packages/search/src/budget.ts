// Search bounds the payload retained for a write independently of server limits.
export let maxBatchRows = 4096
export let maxBatchBytes = 8 * 1024 * 1024
export let maxVectorDimensions = 16384

export let fieldOverheadBytes = 16

/** Count a stored scalar, serialized JSON string or packed vector, including field overhead. */
export function fieldBytes(value: unknown) {
	if (typeof value === 'string') return fieldOverheadBytes + Buffer.byteLength(value)
	if (value instanceof Uint8Array) return fieldOverheadBytes + value.byteLength

	return fieldOverheadBytes
}

/** Reserve space for a packed Float32 vector before calling the embedding provider. */
export function float32VectorBytes(dimensions: number) {
	if (!Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > maxVectorDimensions) {
		throw new RangeError(`Expected 1 to ${maxVectorDimensions} vector dimensions`)
	}

	let formatMarkerBytes = 1

	return fieldOverheadBytes + dimensions * Float32Array.BYTES_PER_ELEMENT + formatMarkerBytes
}
