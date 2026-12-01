export function deferred<T>(): PromiseWithResolvers<T> {
	let resolve!: PromiseWithResolvers<T>['resolve']
	let reject!: PromiseWithResolvers<T>['reject']
	let promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}
