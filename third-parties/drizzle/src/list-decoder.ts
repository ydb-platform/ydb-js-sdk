import type { DriverValueDecoder } from 'drizzle-orm'

type Decoder = DriverValueDecoder<unknown, unknown>
export type MemberDecoders = Map<string, Decoder>

export class ListDecoder {
	#item: Decoder | MemberDecoders

	constructor(item: Decoder | MemberDecoders) {
		this.#item = item
	}

	// QueryClient materializes a fresh array and fresh structs for each list cell.
	mapFromDriverValue(items: unknown[]) {
		let item = this.#item
		if (item instanceof Map) {
			for (let [key, codec] of item) {
				for (let row of items as Record<string, unknown>[]) {
					if (row[key] !== null) row[key] = codec.mapFromDriverValue(row[key])
				}
			}
		} else {
			for (let i = 0; i < items.length; i++) items[i] = item.mapFromDriverValue(items[i])
		}
		return items
	}

	compatible(other: ListDecoder, same: (left: Decoder, right: Decoder) => boolean) {
		let left = this.#item
		let right = other.#item
		if (!(left instanceof Map)) return !(right instanceof Map) && same(left, right)
		if (!(right instanceof Map) || left.size !== right.size) return false
		for (let [key, codec] of left) {
			let member = right.get(key)
			if (!member || !same(codec, member)) return false
		}
		return true
	}
}
