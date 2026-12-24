import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

let app = createRequire(import.meta.url)
let search = createRequire(app.resolve('@ydbjs/search'))

for (let name of [
	'@ydbjs/core',
	'@ydbjs/query/interop',
	'@ydbjs/value/primitive',
	'@ydbjs/value/vector',
]) {
	assert.equal(search.resolve(name), app.resolve(name), `Duplicate installation of ${name}`)
}
