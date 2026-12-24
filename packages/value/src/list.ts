import { create } from '@bufbuild/protobuf'
import * as Ydb from '@ydbjs/api/value'

import { type Type, TypeKind } from './type.js'
import type { Value } from './value.js'
import { NullType } from './null.js'
import { assertType } from './type-check.js'

export class ListType implements Type {
	readonly item: Type
	#typeInstance?: Ydb.Type

	constructor(item: Type) {
		this.item = item
	}

	get kind(): TypeKind.LIST {
		return TypeKind.LIST
	}

	encode(): Ydb.Type {
		if (!this.#typeInstance) {
			this.#typeInstance = create(Ydb.TypeSchema, {
				type: { case: 'listType', value: { item: this.item.encode() } },
			})
		}

		return this.#typeInstance
	}
}

export class List<T extends Value = Value> implements Value<ListType> {
	readonly type: ListType
	readonly items: T[]
	#valueInstance?: Ydb.Value

	constructor(...items: T[]) {
		this.type = new ListType(items[0]?.type ?? new NullType())
		for (let i = 0; i < items.length; i++) {
			assertType(items[i]!.type, this.type.item, `List item ${i}`)
		}
		this.items = items
	}

	encode(): Ydb.Value {
		if (!this.#valueInstance) {
			this.#valueInstance = create(Ydb.ValueSchema, {
				items: this.items.map((item) => item.encode()),
			})
		}

		return this.#valueInstance
	}

	*[Symbol.iterator](): Iterator<T> {
		for (let i = 0; i < this.items.length; i++) {
			yield this.items[i]!
		}
	}
}
