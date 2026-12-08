#!/usr/bin/env bash
set -euo pipefail

commit=$(git rev-parse --short HEAD)
built_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
{
  echo "APP_COMMIT=$commit"
  echo "APP_BUILT_AT=$built_at"
} >> "$GITHUB_ENV"

release_tsv=$(gh release view --repo "$GH_REPO" --json tagName,url,publishedAt --jq '[.tagName, .url, .publishedAt] | @tsv' 2>/dev/null || true)
if [ -n "$release_tsv" ]; then
  IFS=$'\t' read -r tag url published <<< "$release_tsv"
  if [ -n "$tag" ]; then
    obj_type=$(gh api "repos/$GH_REPO/git/ref/tags/$tag" --jq '.object.type' 2>/dev/null || true)
    target_sha=$(gh api "repos/$GH_REPO/git/ref/tags/$tag" --jq '.object.sha' 2>/dev/null || true)
    if [ "$obj_type" = "tag" ] && [ -n "$target_sha" ]; then
      target_sha=$(gh api "repos/$GH_REPO/git/tags/$target_sha" --jq '.object.sha' 2>/dev/null || true)
    fi
    if [ "$target_sha" = "$HEAD_SHA" ]; then
      version="$tag"
    else
      version="${tag}+${commit}"
    fi
    {
      echo "APP_VERSION=$version"
      echo "APP_TAG=$tag"
      echo "APP_RELEASE_URL=$url"
      echo "APP_RELEASED_AT=$published"
    } >> "$GITHUB_ENV"
  fi
fi
