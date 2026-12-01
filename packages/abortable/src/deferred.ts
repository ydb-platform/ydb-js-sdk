/** Create a promise and its settlement functions on every supported runtime. */
export let withResolvers: typeof Promise.withResolvers =
	Promise.withResolvers?.bind(Promise) ??
	function <T>(): PromiseWithResolvers<T> {
		let resolve!: PromiseWithResolvers<T>['resolve']
		let reject!: PromiseWithResolvers<T>['reject']
		let promise = new Promise<T>((res, rej) => {
			resolve = res
			reject = rej
		})
		return { promise, resolve, reject }
	}
