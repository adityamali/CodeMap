#!/usr/bin/env bash
# Deploy only the pushed Git tree. Keep local drafts, generated output and credentials out.
set -euo pipefail
sha=$(git rev-parse HEAD)
branch=$(git symbolic-ref --quiet --short HEAD)
remote=$(git ls-remote --exit-code origin "refs/heads/$branch" | cut -f1)
if [[ "$remote" != "$sha" ]]; then echo 'Push the tested revision to the current branch first' >&2; exit 1; fi
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
git archive "$sha" | tar -xf - -C "$dir"
mkdir "$dir/.vercel"
cp .vercel/project.json "$dir/.vercel/project.json"
(cd "$dir" && vercel deploy --prod --yes --meta "release=$sha" --env "CODEMAP_RELEASE=$sha")
