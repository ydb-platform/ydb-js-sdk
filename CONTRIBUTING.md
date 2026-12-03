# Contributing to YDB JavaScript SDK

Thanks for your interest in contributing! This monorepo contains multiple `@ydbjs/*` packages.

## Prerequisites

- Node.js 22.12 or newer on the 22, 24 or 26 release lines, npm >= 10
- Docker (for integration/e2e tests using local YDB)

## Setup

```bash
git clone --branch v6 https://github.com/ydb-platform/ydb-js-sdk.git
cd ydb-js-sdk
npm ci
```

The root installation covers SDK development, tests, and examples. Examples stay in the workspace graph so Changesets updates their SDK dependency ranges. Documentation is also a workspace on v6.

```bash
# Documentation
npm run dev --prefix docs
npm run build --prefix docs

# Run an example from the workspace
npm start --workspace=@ydbjs/examples-query
```

## Development

- Build all packages: `npm run build`
- Run unit tests: `npm test -- --project uni`
- Run integration tests (requires Docker): `npm test -- --project int`
- Run all tests: `npm test`
- Lint: `npm run lint`

## Commit & PR Guidelines

Target `main` for v7 development. Target `v6` for fixes and features that preserve v6 compatibility, including its supported Node.js versions.
If a bug affects both lines, fix it on `v6` with a regression test, then open a linked PR against `main`. If a fix has already landed on `main`, backport the relevant commit or adapt the fix and test to the v6 API.
Each PR that changes a published package carries the changeset appropriate to its branch. Keep version bumps, generated changelogs and release PRs on their own branch.

Query session, retry and transaction logic and the Topic reader and writer state machines share their source files across `v6` and `main`. Land shared fixes and their regression tests on `v6` first. Carry the same commits into the v7 development branch. Keep differences in public entry points, value conversion and transport bindings at their package boundaries.
Run the same Query transaction and Topic offset tests on both releases, including the Topic end-to-end test against YDB.

- Keep changes scoped and minimal per PR
- Update relevant READMEs when changing public APIs
- Add/adjust tests alongside code changes
- For breaking changes, include migration notes in the PR description

## Release Process

We use Changesets to manage versions and changelogs. The v6 release workflow runs Changesets on Node.js 24. Use Node.js 24 for local release rehearsals.

- Add a changeset: `npx @changesets/cli`
- Changesets opens a release PR against `v6`. See [Releasing](./RELEASING.md) to review and publish a v6 update.

## Running Local YDB for Tests

Integration tests use a local YDB container. CI spins it automatically; locally you can set env vars to reuse your own instance, or rely on the test setup script.

Key envs:

- `YDB_CONNECTION_STRING`, `YDB_STATIC_CREDENTIALS_*`

See `vitest.setup.ydb.ts` for details.

## Code Style

- TypeScript strict mode
- Avoid one-letter variable names
- Prefer explicit types in public APIs

## Questions?

Open an issue or start a discussion in the repository.
