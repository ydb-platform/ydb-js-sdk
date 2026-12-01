# Releasing a v6 update

1. Merge compatible fixes and features with changesets into `v6`. The Release workflow collects them in a PR from `changeset-release/v6` to `v6`.
2. Review the package versions, dependency ranges and changelogs in the release PR. Check that the v6 CI matrix passes and that each proposed package version is still unused in npm.
3. Merge the release PR to publish the affected packages. During v7 development, releases from this branch update npm’s `latest` tag.
4. Check `npm view <package> dist-tags`. Install the published versions in a fresh application and run an example from this branch against YDB.

Before the first stable v7 release, switch the v6 publish command to `changeset publish --tag maintenance-v6`. Coordinate package versions with maintainers of `main`, especially for adapters and packages that retain the same major on both branches.
See the [v7 release plan](https://github.com/ydb-platform/ydb-js-sdk/blob/main/RELEASING.md) for the order of the cutover.
