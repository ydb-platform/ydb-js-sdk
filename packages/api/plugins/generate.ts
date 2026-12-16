import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let api = 'fd3c7b68eb6804a118c9e2309edd144697f165ef'
let server = 'bdb8ad4a5a0303059ef1c7a0a63fd6ff9b98d455'

function message(proto: string, name: string) {
	let block = proto.match(new RegExp(`^message ${name} \\{[\\s\\S]*?^\\}`, 'm'))?.[0]
	if (!block) {
		throw new Error(`Missing YDB message ${name}`)
	}

	return block
}

// Remove this overlay once ydb-api-protos exports both full-text index kinds and their settings.
async function addFulltext(path: string) {
	let proto = readFileSync(path, 'utf8')
	if (proto.includes('FulltextIndexSettings')) {
		throw new Error(
			'Review the full-text overlay: ydb-api-protos now exports full-text settings'
		)
	}

	let response = await fetch(
		`https://raw.githubusercontent.com/ydb-platform/ydb/${server}/ydb/public/api/protos/ydb_table.proto`
	)
	if (!response.ok) {
		throw new Error(`Cannot fetch the YDB table protocol: ${response.status}`)
	}

	let upstream = await response.text()
	for (let name of ['TableIndex', 'TableIndexDescription']) {
		let original = message(proto, name)
		let fields = message(upstream, name).match(
			/^ +GlobalFulltext(?:Plain|Relevance)Index .+;$/gm
		)
		if (fields?.length !== 2 || !original.includes('oneof type {')) {
			throw new Error(`Unexpected ${name} index variants`)
		}

		proto = proto.replace(
			original,
			original.replace('oneof type {', 'oneof type {\n' + fields.join('\n'))
		)
	}

	for (let name of [
		'FulltextIndexSettings',
		'GlobalFulltextPlainIndex',
		'GlobalFulltextRelevanceIndex',
	]) {
		// The API export omits the physical index tables and their GlobalIndexSettings type.
		proto += '\n' + message(upstream, name).replace(/^ +GlobalIndexSettings .+;\n/gm, '') + '\n'
	}

	writeFileSync(path, proto)
}

function buf(...args: string[]) {
	execFileSync('buf', args, { stdio: 'inherit' })
}

let input = mkdtempSync(join(tmpdir(), 'ydb-api-'))
let protos = join(input, 'protos')
let source = `https://github.com/ydb-platform/ydb-api-protos.git#ref=${api},depth=1`
try {
	buf('export', source, '--output', input)
	await addFulltext(join(protos, 'ydb_table.proto'))

	buf('generate', input, '--template', 'buf.gen.yaml', '--path', protos)
	buf(
		'generate',
		input,
		'--template',
		'buf.gen.grpc.yaml',
		'--exclude-path',
		join(input, 'draft'),
		'--exclude-path',
		protos
	)
} finally {
	rmSync(input, { recursive: true, force: true })
}
