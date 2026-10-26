# Releasing a v6 update

1. Merge compatible fixes and features with changesets into `v6`. The Release workflow collects them in a PR from `changeset-release/v6` to `v6`.
2. Review the package versions, dependency ranges and changelogs in the release PR. Check that the v6 CI matrix passes and that each proposed package version is still unused in npm.
3. Merge the release PR to publish the affected packages. During v7 development, releases from this branch update npm’s `latest` tag.
4. Check `npm view <package> dist-tags`. Install the published versions in a fresh application and run an example from this branch against YDB.

## Versioning Strategy

- Packages follow SemVer.
- Packages are versioned independently based on their own changesets.
- Pre-releases use the `alpha` tag; stable uses `latest`.

See VERSIONING.md for details.

## Preconditions

- Node >= 20.19, npm >= 10
- All tests green: `npm test:all`
- Lint clean: `npm run lint`
- Changelog entries prepared via Changesets in `.changeset/`
- No uncommitted files; CI green on main.

## Release Steps

1. Ensure workspace builds and tests pass

```bash
npm run build
npm test:all
```

2. Verify package entry points and exports with ATTW

```bash
npm run attw
```

3. Bump versions and generate changelogs (Changesets)

```bash
npm run version
```

4. Publish to npm (stable)

```bash
# Ensure you are authenticated: npm whoami
NPM_CONFIG_PROVENANCE=true npm run publish
```

5. Create GitHub Release

- Tag matches monorepo state (e.g., v7.0.0)
- Paste aggregated changelog highlights

6. Announce breaking changes and migration notes

- Link MIGRATION.md sections in release notes

## Alpha → Stable Transition

- Remove `publishConfig.tag: alpha` in packages slated for stable
- Verify dependencies across packages resolve to stable ranges
- Update documentation to remove “alpha” suffixes in install commands

## Smoke Verification

- Run example apps in `examples/`
- Install packages in a fresh project and run a simple query
