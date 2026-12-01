import type { DriverIdentity } from '@ydbjs/core'

type ConnectionState = { live: Set<bigint>; pessimized: Set<bigint> }

export class ConnectionPoolRegistry {
	#connections = new Map<DriverIdentity, ConnectionState>()

	connections(): ReadonlyMap<DriverIdentity, ConnectionState> {
		return this.#connections
	}

	driverClosed(driver: DriverIdentity): void {
		this.#connections.delete(driver)
	}

	setLive(driver: DriverIdentity, nodeId: bigint): void {
		let state = this.#get(driver)
		state.pessimized.delete(nodeId)
		state.live.add(nodeId)
	}

	setPessimized(driver: DriverIdentity, nodeId: bigint): void {
		let state = this.#get(driver)
		state.live.delete(nodeId)
		state.pessimized.add(nodeId)
	}

	remove(driver: DriverIdentity, nodeId: bigint): void {
		let state = this.#connections.get(driver)
		state?.live.delete(nodeId)
		state?.pessimized.delete(nodeId)
	}

	#get(driver: DriverIdentity): ConnectionState {
		let state = this.#connections.get(driver)
		if (!state) {
			state = { live: new Set(), pessimized: new Set() }
			this.#connections.set(driver, state)
		}
		return state
	}
}
