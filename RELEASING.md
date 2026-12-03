# Releasing the YDB JavaScript SDK

## Stable v6 updates

The `v6` branch starts at the release of `@ydbjs/core@6.3.1` and `@ydbjs/query@6.3.0`. It owns the npm `latest` tag during v7 development.
Changesets collects compatible fixes and features in `changeset-release/v6`, targeting `v6`. Review the affected packages, dependency ranges and changelogs before merging the release PR. Its merge triggers the v6 publish workflow.
Check that the v6 CI matrix passes and that each proposed package version is still unused in npm.
Check the published versions with `npm view <package> dist-tags` and install the affected packages together in a fresh application.

## Developing v7 on main

Changesets collects v7 releases in `changeset-release/main`. Keep that PR open while testing the new APIs. Package versions are independent, including adapters with their own major versions.
Use the pkg.pr.new builds from a single commit to test application migrations. The preview workflow runs the repository examples against YDB with those packages.
Review fixes merged since the v6 branch point for backports. For example, verify the background discovery failure against v6 before porting the driver fix.
Keep the migration notes with each breaking change. Before the stable release, exercise the Query and Topic APIs and the Drizzle and LangChain adapters through their public entry points.

## Switching the stable release to v7

1. Finish any pending v6 release. Check the planned versions on both branches against npm, including packages that keep the same major and adapters on 0.x. Check the ranges declared by already published v6 consumers too. For example, v6 core accepts `@ydbjs/error@^6.0.6`. A release that drops a v6 runtime must fall outside that range. Dist-tags alone cannot isolate incompatible dependencies.
2. On `v6`, change the publish command to `changeset publish --tag maintenance-v6` before enabling publication on `main`. Wait for any v6 publish run using the old command to finish.
3. On `main`, restore the Changesets action’s `publish-script: npm run publish` and the workflow’s `id-token: write` permission. Keep the pending v7 changesets on the branch until that workflow has updated the release PR.
4. Review the final release PR with green CI, passing package export checks and a tested migration from the latest v6 release. Merge it to publish the reviewed packages to npm with `latest`.
5. Check the dist-tags and dependency versions in a fresh install and run a query against YDB. Update the quick start to install the stable v7 packages and link the migration notes in the release announcement.
