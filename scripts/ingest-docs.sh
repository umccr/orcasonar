#!/usr/bin/env bash
#
# Exports the docs sites from their local checkouts with the local docs toolkit (umccr/docs-toolkit's `export-kb`,
# unchanged), then uploads the documents into the ingest bucket that `pnpm cdk-stage deploy Dev/OrcaSonarStatefulStack`
# created. `make ingest-dev` runs it; docs/deploy.md has the steps. Shaped like umccr/frontend-unimelb's
# scripts/publish-docs.sh (`make publish-dev`), which publishes the same sites to docs.ccgcm.dev.
#
#   scripts/ingest-docs.sh dev
#
# Environment, each optional (an empty value means unset):
#
#   SITES               slugs to export, space-separated (default: platform management-knowledgebase orcasonar)
#   DOCS_TOOLKIT_DIR    the docs-toolkit checkout (default: ../../docs-toolkit/main from this repository's root)
#   PLATFORM_DIR        the docs-platform checkout, for /platform/ (default: ../../docs-platform/main)
#   KNOWLEDGEBASE_DIR   the management-knowledgebase checkout (default: ../../management-knowledgebase/main)
#   ORCASONAR_DIR       the orcasonar checkout (default: ../../orcasonar/main, not this worktree, so that the index
#                       holds what docs.ccgcm.dev shows)
#   DOCS_NODE           Node.js 24.12 or later, which the toolkit needs (default: node)
#   INGEST_BUCKET       the ingest bucket (default: the /orcasonar/<stage>/ingest-bucket-name parameter)
#   AWS_PROFILE         (default: umccr-intelligence-prod-admin); AWS_REGION (default: ap-southeast-2)
#   DRY_RUN=1           export, then say what the upload would write and delete, changing nothing
#   ALLOW_MASS_DELETE=1 let the upload delete more than half of a site's documents, for a restructure
#   BUILD_ONLY=1        export and check only, with no AWS call; keeps the exports and says where
#
# Each site is exported from its checkout's committed HEAD (git archive), never its working tree. Every site is
# exported and checked before any is uploaded. export-kb links to https://docs.umccr.org, which it cannot be told
# otherwise yet, so every such link is rewritten to the stage's docs site, which serves the same paths.
#
# Nothing here starts an ingestion job: each object written or deleted under docs/ marks the index stale, and the
# stateless stack's schedule starts one job within 15 minutes. The script ends with the commands to follow it.
#
# Every release umccr/frontend-unimelb publishes to docs.ccgcm.dev is also ingested, from the published commit, by the
# stateless stack's docs ingest pipeline (infrastructure/stage/docs-ingest.ts). This script stays for the first upload,
# before a site's next release, and for uploading by hand. It writes the same docs/<slug>/ prefixes from the local
# checkouts, so it can put an older commit back than the pipeline last ingested: the site's next release corrects it.
#
# bash 3.2 (macOS) compatible: no associative arrays, mapfile or ${var,,}.
set -euo pipefail

INTELLIGENCE_ACCOUNT_ID=782894464535
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# The toolkit's docs origin (docs-toolkit scripts/lib/slug.ts, DOCS_ORIGIN), which the export writes into every link.
TOOLKIT_ORIGIN='https://docs.umccr.org'
# The same, as a pattern that matches it as a whole host: not https://docs.umccr.org.au.
TOOLKIT_ORIGIN_PERL='https://docs\.umccr\.org(?![\w.-])'
TOOLKIT_ORIGIN_ERE='https://docs\.umccr\.org([^A-Za-z0-9_.-]|$)'

fail() {
  printf 'ingest-docs: error: %s\n' "$*" >&2
  exit 1
}
warn() { printf 'ingest-docs: warning: %s\n' "$*" >&2; }
step() { printf '\n==> %s\n' "$*"; }

usage() {
  printf 'usage: %s dev\n' "$0" >&2
  exit 2
}

[ "$#" -eq 1 ] || usage
case "$1" in
  dev)
    STAGE=dev
    SITE_ORIGIN=https://docs.ccgcm.dev
    ;;
  *) usage ;;
esac
PARAMETERS="/orcasonar/$STAGE"

SITES="${SITES:-platform management-knowledgebase orcasonar}"
DOCS_TOOLKIT_DIR="${DOCS_TOOLKIT_DIR:-$REPO_ROOT/../../docs-toolkit/main}"
PLATFORM_DIR="${PLATFORM_DIR:-$REPO_ROOT/../../docs-platform/main}"
KNOWLEDGEBASE_DIR="${KNOWLEDGEBASE_DIR:-$REPO_ROOT/../../management-knowledgebase/main}"
ORCASONAR_DIR="${ORCASONAR_DIR:-$REPO_ROOT/../../orcasonar/main}"
DOCS_NODE="${DOCS_NODE:-node}"
INGEST_BUCKET="${INGEST_BUCKET:-}"
AWS_PROFILE="${AWS_PROFILE:-umccr-intelligence-prod-admin}"
AWS_REGION="${AWS_REGION:-ap-southeast-2}"
DRY_RUN="${DRY_RUN:-}"
ALLOW_MASS_DELETE="${ALLOW_MASS_DELETE:-}"
BUILD_ONLY="${BUILD_ONLY:-}"
export AWS_PROFILE AWS_REGION

# Only 1 turns a switch on. Anything else but 0 or empty is refused, so DRY_RUN=true cannot upload for real.
check_switch() {
  case "$2" in
    '' | 0 | 1) ;;
    *) fail "$1 must be 1, 0 or empty, not '$2'" ;;
  esac
}
check_switch DRY_RUN "$DRY_RUN"
check_switch ALLOW_MASS_DELETE "$ALLOW_MASS_DELETE"
check_switch BUILD_ONLY "$BUILD_ONLY"

# The checkout, the variable that names it, and the GitHub repository of each site: the same slugs as
# umccr/frontend-unimelb's lib/docs/infra/sites.ts, and so as docs.ccgcm.dev's paths. The same sites and repositories
# as INDEXED_SITES in infrastructure/stage/config.ts, which the pipeline ingests; test/docs-ingest.test.ts checks.
site_source() {
  case "$1" in
    platform)
      CHECKOUT="$PLATFORM_DIR" CHECKOUT_VARIABLE=PLATFORM_DIR REPOSITORY=umccr/docs-platform
      ;;
    management-knowledgebase)
      CHECKOUT="$KNOWLEDGEBASE_DIR" CHECKOUT_VARIABLE=KNOWLEDGEBASE_DIR REPOSITORY=umccr/management-knowledgebase
      ;;
    orcasonar)
      CHECKOUT="$ORCASONAR_DIR" CHECKOUT_VARIABLE=ORCASONAR_DIR REPOSITORY=umccr/orcasonar
      ;;
    *) return 1 ;;
  esac
}

# A directory's absolute path, or nothing when it does not exist.
resolve_dir() { (cd "$1" 2>/dev/null && pwd -P); }

# --- The sites ---

SLUG_PATTERN='^[a-z0-9-]+$'
selected=" "
for slug in $SITES; do
  [[ $slug =~ $SLUG_PATTERN ]] || fail "'$slug' in SITES is not a site slug"
  site_source "$slug" || fail "'$slug' is not a known site; SITES may name: platform management-knowledgebase orcasonar"
  case "$selected" in *" $slug "*) fail "'$slug' is in SITES more than once" ;; esac
  selected="$selected$slug "
done
[ "$selected" != " " ] || fail "SITES names no site"

# --- Node.js for the toolkit ---

NODE_HINT="the docs toolkit needs Node.js 24.12 or later: with nvm, DOCS_NODE=\"\$(nvm which 24)\""
NODE_BIN="$(command -v "$DOCS_NODE" 2>/dev/null || true)"
[ -n "$NODE_BIN" ] || fail "Node.js not found at DOCS_NODE='$DOCS_NODE'; $NODE_HINT"
NODE_VERSION="$("$NODE_BIN" -p 'process.versions.node' 2>/dev/null || true)"
node_major="${NODE_VERSION%%.*}"
node_rest="${NODE_VERSION#*.}"
node_minor="${node_rest%%.*}"
NUMBER='^[0-9]+$'
if ! [[ $node_major =~ $NUMBER && $node_minor =~ $NUMBER ]] ||
  [ "$node_major" -lt 24 ] || { [ "$node_major" -eq 24 ] && [ "$node_minor" -lt 12 ]; }; then
  fail "$NODE_BIN is Node.js ${NODE_VERSION:-of an unknown version}; $NODE_HINT"
fi
NODE_DIR="$(dirname "$NODE_BIN")"

command -v perl >/dev/null 2>&1 || fail "perl is needed to rewrite the exported links, and was not found"

# --- The checkouts ---

TOOLKIT="$(resolve_dir "$DOCS_TOOLKIT_DIR")" || true
[ -n "$TOOLKIT" ] || fail "docs-toolkit not found at $DOCS_TOOLKIT_DIR; set DOCS_TOOLKIT_DIR"
[ -f "$TOOLKIT/scripts/cli.ts" ] || fail "$TOOLKIT is not a docs-toolkit checkout: it has no scripts/cli.ts"

for slug in $selected; do
  site_source "$slug"
  checkout="$(resolve_dir "$CHECKOUT")" || true
  [ -n "$checkout" ] || fail "the $slug checkout is not at $CHECKOUT; set $CHECKOUT_VARIABLE"
  git -C "$checkout" rev-parse --verify --quiet 'HEAD^{commit}' >/dev/null ||
    fail "$checkout is not a git checkout with a commit; set $CHECKOUT_VARIABLE"
  git -C "$checkout" cat-file -e HEAD:docs-site.yml 2>/dev/null ||
    fail "$checkout has no committed docs-site.yml at its root, so it is not the $slug site"
done

# --- AWS: the account and the bucket ---

if [ "$BUILD_ONLY" = 1 ]; then
  step "Build only: no AWS call, nothing is uploaded"
else
  command -v aws >/dev/null 2>&1 || fail "the AWS CLI is not installed"
  account="$(aws sts get-caller-identity --query Account --output text 2>&1)" ||
    fail "AWS profile $AWS_PROFILE gives no credentials ($account). Sign in: aws sso login --sso-session unimelb-sso"
  [ "$account" = "$INTELLIGENCE_ACCOUNT_ID" ] ||
    fail "AWS profile $AWS_PROFILE is account $account, not umccr-intelligence-prod ($INTELLIGENCE_ACCOUNT_ID)"
  if [ -z "$INGEST_BUCKET" ]; then
    INGEST_BUCKET="$(aws ssm get-parameter --name "$PARAMETERS/ingest-bucket-name" \
      --query Parameter.Value --output text 2>&1)" ||
      fail "cannot read $PARAMETERS/ingest-bucket-name ($INGEST_BUCKET): deploy Dev/OrcaSonarStatefulStack first"
  fi
  case "$INGEST_BUCKET" in
    '' | None) fail "$PARAMETERS/ingest-bucket-name is empty: deploy Dev/OrcaSonarStatefulStack first" ;;
  esac
  if [ "$DRY_RUN" = 1 ]; then mode=', dry run: nothing will change'; else mode=''; fi
  step "Uploading to s3://$INGEST_BUCKET/docs/ as $AWS_PROFILE ($account, $AWS_REGION)$mode"
fi

# --- The toolkit's dependencies ---

COREPACK="$NODE_DIR/corepack"
[ -x "$COREPACK" ] || COREPACK="$(command -v corepack 2>/dev/null || true)"
[ -n "$COREPACK" ] || fail "corepack not found beside $NODE_BIN; install it with npm install --global corepack"

step "Installing docs-toolkit's dependencies in $TOOLKIT"
(cd "$TOOLKIT" && PATH="$NODE_DIR:$PATH" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 "$COREPACK" pnpm install --frozen-lockfile)
# The toolkit's CLI on Node.js 24, first on PATH for anything it starts. pnpm would set INIT_CWD, which the CLI
# resolves paths against; unset, paths are relative to where it runs. No git variables, so an exported tree reads as no
# repository.
toolkit() {
  env -u INIT_CWD -u GIT_DIR -u GIT_WORK_TREE PATH="$NODE_DIR:$PATH" \
    "$NODE_BIN" "$TOOLKIT/scripts/cli.ts" "$@"
}
printf '%s, %s at %s\n' "$(toolkit --version)" "$(git -C "$TOOLKIT" describe --tags --always --dirty 2>/dev/null ||
  echo 'not a git checkout')" "$TOOLKIT"

# --- Export and check every site, from its committed HEAD ---

WORK="$(mktemp -d "${TMPDIR:-/tmp}/orcasonar-ingest.XXXXXX")"
finish() {
  if [ "$BUILD_ONLY" = 1 ]; then
    printf '\nExported documents are in %s/kb\n' "$WORK"
  else
    rm -rf "$WORK"
  fi
}
trap finish EXIT

for slug in $selected; do
  site_source "$slug"
  checkout="$(resolve_dir "$CHECKOUT")"
  sha="$(git -C "$checkout" rev-parse HEAD)"
  step "Exporting /$slug/ from $REPOSITORY ${sha:0:12} ($checkout)"
  if [ -n "$(git -C "$checkout" status --porcelain)" ]; then
    warn "$checkout has uncommitted changes, which are not exported: exporting its last commit"
  fi

  src="$WORK/src/$slug"
  kb="$WORK/kb/$slug"
  mkdir -p "$src"
  git -C "$checkout" archive --format=tar HEAD | tar -x -C "$src"

  # From the exported tree's root, which the toolkit then takes as the repository: the tree has no .git.
  (cd "$src" && toolkit export-kb --config docs-site.yml --slug "$slug" --out "$kb" --commit "$sha")
  documents="$(find "$kb" -type f -name '*.md' | wc -l | tr -d ' ')"
  [ "$documents" -gt 0 ] || fail "the $slug export has no documents; refusing to upload it"

  # Every link to the toolkit's origin, in the documents and in their metadata's url, goes to the stage's site.
  find "$kb" -type f -exec perl -pi -e "s{$TOOLKIT_ORIGIN_PERL}{$SITE_ORIGIN}g" {} +
  left="$(grep -rlE "$TOOLKIT_ORIGIN_ERE" "$kb" || true)"
  [ -z "$left" ] || fail "links to $TOOLKIT_ORIGIN are left in the $slug export after the rewrite: $left"
  printf '%s: %s documents, links pointed at %s\n' "$slug" "$documents" "$SITE_ORIGIN"
done

if [ "$BUILD_ONLY" = 1 ]; then
  exit 0
fi

# --- Check what the upload would delete, for every site, before uploading any ---

for slug in $selected; do
  prefix="docs/$slug/"
  remote="$(aws s3api list-objects-v2 --bucket "$INGEST_BUCKET" --prefix "$prefix" \
    --query 'length(Contents || `[]`)' --output json 2>&1)" ||
    fail "cannot list s3://$INGEST_BUCKET/$prefix ($remote)"
  [[ $remote =~ $NUMBER ]] || fail "cannot count the objects under s3://$INGEST_BUCKET/$prefix ($remote)"
  plan="$(aws s3 sync "$WORK/kb/$slug/" "s3://$INGEST_BUCKET/$prefix" --delete --dryrun --no-progress 2>&1)" ||
    fail "cannot compare the $slug export with s3://$INGEST_BUCKET/$prefix ($plan)"
  deletes="$(printf '%s\n' "$plan" | grep -c '^(dryrun) delete: ' || true)"
  printf '%s: %s objects under %s, %s to delete\n' "$slug" "$remote" "$prefix" "$deletes"
  # As the toolkit's own publish: more than half of what is there would be deleted.
  if [ "$remote" -gt 0 ] && [ $((deletes * 2)) -gt "$remote" ] && [ "$ALLOW_MASS_DELETE" != 1 ]; then
    fail "uploading $slug would delete $deletes of the $remote objects under $prefix. If that is intended (for example a restructure), rerun with ALLOW_MASS_DELETE=1"
  fi
done

# --- Upload ---

for slug in $selected; do
  prefix="docs/$slug/"
  step "Uploading /$slug/ to s3://$INGEST_BUCKET/$prefix"
  set -- s3 sync "$WORK/kb/$slug/" "s3://$INGEST_BUCKET/$prefix" --delete --no-progress
  if [ "$DRY_RUN" = 1 ]; then set -- "$@" --dryrun; fi
  aws "$@"
done

if [ "$DRY_RUN" = 1 ]; then
  step "Dry run: nothing was uploaded or deleted"
  exit 0
fi

kb_id="$(aws ssm get-parameter --name "$PARAMETERS/knowledge-base-id" --query Parameter.Value --output text)"
ds_id="$(aws ssm get-parameter --name "$PARAMETERS/data-source-id" --query Parameter.Value --output text)"
step "Uploaded. The schedule starts an ingestion job within 15 minutes, for knowledge base $kb_id, data source $ds_id."
cat <<EOF
Follow it (the newest job first):
  aws bedrock-agent list-ingestion-jobs --knowledge-base-id $kb_id --data-source-id $ds_id \\
    --sort-by attribute=STARTED_AT,order=DESCENDING --max-results 1 \\
    --query 'ingestionJobSummaries[0].[status,statistics.numberOfDocumentsFailed]'
Or start one now, rather than wait:
  aws bedrock-agent start-ingestion-job --knowledge-base-id $kb_id --data-source-id $ds_id
EOF
