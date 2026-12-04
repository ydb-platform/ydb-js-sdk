# Releasing the YDB JavaScript SDK

| Branch | npm dist-tag | Changesets mode                                | Install                          |
| ------ | ------------ | ---------------------------------------------- | -------------------------------- |
| `v6`   | `latest`     | Stable, with no `.changeset/pre.json`          | `npm install @ydbjs/core@latest` |
| `main` | `alpha`      | Pre-release, with `mode: pre` and `tag: alpha` | `npm install @ydbjs/core@alpha`  |

Packages have independent versions. For example, the first v7 Core pre-release can be `7.0.0-alpha.0`, while a new adapter can publish a 0.x alpha. An npm dist-tag selects a version for installation. Dependencies resolve according to their own semver ranges.

## Publish from either branch

Before the first alpha, compare each independently versioned package’s planned v6 stable version with the stable target of its v7 alpha. If they coincide, finish the v6 release first and bring its version commit into `main` before entering pre-release mode. For example, publishing LangChain 0.2.0 from `v6` gives a pending minor on `main` the target 0.3.0-alpha.0.

1. Merge changesets into the appropriate branch. A shared fix lands on `v6` first and reaches `main` through the branch integration. Changesets opens or updates the branch's **Version Packages** PR. The target branch determines which dist-tag its releases use.
2. Review the versions, changelogs, and internal dependency ranges in the version PR. For an alpha, check the pre-release suffixes and make sure dependencies on unpublished v7 APIs will resolve to their matching alpha packages. Check CI before merging.
3. Merge the version PR to trigger publication. The workflow checks the branch's pre-release state, packs the packages, and verifies the version and dist-tag of each tarball in the resulting publish plan. It publishes those tarballs from the checked plan. A manual run on the release branch can retry a partial publication.
4. Check `npm view <package> dist-tags --json` for the resulting tags and install the affected versions together in a fresh application.

Start a new alpha cycle by running `npx --yes @changesets/cli@3.1.0 pre enter alpha` once on `main` and committing `.changeset/pre.json`. Changesets updates that file in subsequent version PRs. In pre-release mode, the CLI selects the tag from its state. If the registry history makes Changesets propose `latest` on `main`, the workflow stops before publication. Inspect the package's versions and tags before retrying.

## Release access

Configure this repository and the `release.yml` workflow as an npm trusted publisher for each package. GitHub-hosted runners authenticate to npm with OIDC. The workflow needs `id-token: write` for npm, `contents: write` for release commits, tags and GitHub Releases, and `pull-requests: write` for version PRs. Enable **Allow GitHub Actions to create and approve pull requests** in the repository's Actions settings. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

## Promote v7 to stable

1. Finish pending v6 releases and let active publish runs complete. Check planned versions and dependency ranges against published v6 packages, including shared majors and 0.x adapters. An incompatible v7 dependency must fall outside the ranges already published by v6.
2. Land a coordinated workflow change that assigns `maintenance-v6` to stable v6 publications and allows the pre-release exit on `main`. Apply it to both branches before publishing v7 to `latest`. Have the stable v6 publisher explicitly select `maintenance-v6` with `changeset publish --tag maintenance-v6` and update its channel checks accordingly.
3. Run `npx --yes @changesets/cli@3.1.0 pre exit` on `main` and commit the exit state. Changesets then prepares a stable version PR and removes the pre-release state. Review its final versions and dependencies before merging.
4. After publication, verify that `latest` selects the intended stable v7 versions and that `maintenance-v6` selects the intended v6 versions for packages maintained on both lines.
