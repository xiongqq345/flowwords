#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

REPO_NAME="${1:-flowwords}"

if ! command -v gh >/dev/null 2>&1; then
  echo "Error: GitHub CLI (gh) is not installed. Run: brew install gh" >&2
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "GitHub CLI is not logged in yet."
  echo "Run this command once in your terminal, then re-run ./scripts/deploy_github.sh:"
  echo "  gh auth login -h github.com -p https -s repo,gist"
  exit 1
fi

OWNER="$(gh api user --jq '.login')"
if [[ -z "$OWNER" ]]; then
  echo "Failed to resolve GitHub username via gh api user." >&2
  exit 1
fi

echo "Authenticated as GitHub user: $OWNER"

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "Warning: uncommitted changes present; please commit before deploying." >&2
fi

if ! git remote get-url origin >/dev/null 2>&1; then
  if gh repo view "${OWNER}/${REPO_NAME}" >/dev/null 2>&1; then
    git remote add origin "https://github.com/${OWNER}/${REPO_NAME}.git"
  else
    gh repo create "$REPO_NAME" --public --source=. --remote=origin --description "FlowWords — Daily 30-Min FSRS Vocabulary & Spoken English PWA"
  fi
fi

# Ensure gh credential helper works for HTTPS pushes
gh auth setup-git

echo "Pushing HEAD to origin/main..."
git push -u origin HEAD:main

echo "Enabling GitHub Pages on main / ..."
if gh api "repos/${OWNER}/${REPO_NAME}/pages" >/dev/null 2>&1; then
  echo "GitHub Pages already configured."
else
  gh api "repos/${OWNER}/${REPO_NAME}/pages" -X POST \
    -f "source[branch]=main" \
    -f "source[path]=/" >/dev/null
fi

PAGES_URL="https://${OWNER}.github.io/${REPO_NAME}/"
echo ""
echo "=================================================="
echo "FlowWords deployed!"
echo "Web & iPhone URL : $PAGES_URL"
echo "GitHub Repo      : https://github.com/${OWNER}/${REPO_NAME}"
echo ""
echo "Note: First GitHub Pages build usually goes live in 30-90 seconds."
echo "=================================================="
