#!/usr/bin/env bash
set -euo pipefail

case "$RELEASE_CHANNEL" in
  latest) version_pattern='^[^-]+$' ;;
  alpha) version_pattern='-alpha\.[0-9]+$' ;;
  *) echo "Unknown release channel: $RELEASE_CHANNEL" >&2; exit 1 ;;
esac

packed="$RUNNER_TEMP/changesets-packed"
npx --yes --package=@changesets/cli@3.1.0 -- changeset pack --out-dir "$packed"
jq -e --arg tag "$RELEASE_CHANNEL" --arg pattern "$version_pattern" '
  all(.plan[][] | select(.kind == "publish");
    if .tag == $tag and (.version | test($pattern))
    then true else error("Unexpected release: \(.name)@\(.version) (\(.tag))") end)
' "$packed/publish-plan.json"

npm run publish -- --from-pack-dir "$packed"
