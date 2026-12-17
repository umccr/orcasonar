# Shortcuts for this repository. Run `make install` once, then `make check-all` and `make test-all` before pushing.

PNPM ?= pnpm

.PHONY: install check check-all fix audit-fix test test-all dev cdk-list cdk-synth ingest-dev clean

# The pnpm workspace, app included, and the git hook that runs the pre-commit hooks on each commit, with their
# environments, so a first commit has nothing to download.
install:
	@$(PNPM) install --frozen-lockfile
	@pre-commit install --install-hooks

# Dependency audit (the whole workspace, app included), formatting, lint, then the pre-commit hooks.
check:
	@$(PNPM) audit
	@$(PNPM) prettier
	@$(PNPM) lint
	@pre-commit run --all-files

# Also the app's lint, formatting and type checks.
check-all: check
	@(cd app && $(PNPM) check)

fix:
	@$(PNPM) prettier-fix
	@$(PNPM) lint-fix
	@(cd app && $(PNPM) format:fix && $(PNPM) lint:fix)

# Adds overrides that force patched versions; prefer `pnpm update <package>` when the patch is in range.
audit-fix:
	@$(PNPM) audit --fix

# Infrastructure tests (jest and cdk-nag).
test:
	@$(PNPM) test

# Infrastructure and app tests.
test-all: test
	@(cd app && $(PNPM) test)

# The API locally, with in-memory stores, on http://127.0.0.1:8787/api/v1.
dev:
	@(cd app && $(PNPM) dev)

# The stage stacks without a pipeline (`pnpm cdk-stage`), then the two pipelines (`pnpm cdk-stateful`, `cdk-stateless`).
cdk-list:
	@$(PNPM) cdk-stage list
	@$(PNPM) cdk-stateful list
	@$(PNPM) cdk-stateless list

cdk-synth:
	@$(PNPM) cdk-stage synth --quiet
	@$(PNPM) cdk-stateful synth --quiet
	@$(PNPM) cdk-stateless synth --quiet

# Export the docs sites from their local checkouts (committed HEAD) with the local docs-toolkit, and upload them to dev's
# ingest bucket; the stack's schedule then starts an ingestion job within 15 minutes. Deploy Dev/OrcaSonarStatefulStack
# first. Each published release is also ingested by the docs ingest pipeline; this is for the first upload and by hand.
# See scripts/ingest-docs.sh and docs/deploy.md.
#   make ingest-dev                               every site
#   make ingest-dev SITES=platform                one site
#   make ingest-dev DRY_RUN=1                     export, then list what would change, uploading nothing
#   make ingest-dev BUILD_ONLY=1                  export and check only, with no AWS call
#   make ingest-dev DOCS_NODE="$$(nvm which 24)"  when node is not 24.12 or later
ingest-dev:
	@SITES="$(SITES)" DRY_RUN="$(DRY_RUN)" ALLOW_MASS_DELETE="$(ALLOW_MASS_DELETE)" BUILD_ONLY="$(BUILD_ONLY)" \
	  DOCS_NODE="$(DOCS_NODE)" DOCS_TOOLKIT_DIR="$(DOCS_TOOLKIT_DIR)" PLATFORM_DIR="$(PLATFORM_DIR)" \
	  KNOWLEDGEBASE_DIR="$(KNOWLEDGEBASE_DIR)" ORCASONAR_DIR="$(ORCASONAR_DIR)" INGEST_BUCKET="$(INGEST_BUCKET)" \
	  AWS_PROFILE="$(AWS_PROFILE)" bash scripts/ingest-docs.sh dev

clean:
	@rm -rf cdk.out
