# OrcaSonar

OrcaBus runs the pipelines and workflows, OrcaHouse holds the data, and OrcaSonar finds the knowledge and
documentation behind them. Release 1 answers questions about UMCCR's documentation for the chat panel on
[docs.ccgcm.dev](https://docs.ccgcm.dev) and for the portal's apps, through one API, at
`https://orcasonar.ccgcm.dev/api/v1` in dev. Claude writes each answer from passages that a Bedrock managed knowledge
base retrieves, with numbered citations that link to the pages. Everything stays in Australia under OrcaSonar's own
KMS key, and questions are kept 30 days and never logged ([data and privacy](docs/architecture.md#data-and-privacy)).

## How it fits together

```text
docs chat panel, the portal's apps ──HTTPS──▶ AWS WAF ─▶ API Gateway REST API ─▶ Lambda authorizer (Cognito ID token)
                                                  │
                                                  ├─ POST /chat (streamed) ─▶ chat Lambda ─▶ budget (DynamoDB)
                                                  │                                       ─▶ knowledge base: Retrieve
                                                  │                                       ─▶ Claude on Bedrock, with the guardrail
                                                  │                                       ─▶ 30-day records (S3)
                                                  ├─ /search, /documents/{id}, /feedback, /chat/history ─▶ query Lambda
                                                  ├─ /audit/* (audit group only) ─▶ audit Lambda ─▶ audit log (DynamoDB)
                                                  └─ /health, /schema/* ─▶ API Gateway itself: no token, no Lambda

docs site published (frontend-unimelb) ─▶ event bus ─▶ dispatch Lambda ─▶ fetch build (clones the commit)
  ─▶ docs ingest pipeline: export-kb, then sync ─┐
make ingest-dev, by hand ───────────────────────┴▶ ingest bucket docs/<slug>/
  ─▶ (every 15 minutes, if changed) ingestion job ─▶ knowledge base
```

| Piece                                                                                                  | Where                                                                 |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| API, WAF, authorizer, functions, docs ingest pipeline, ingestion schedule, alarms, budget              | `OrcaSonarStatelessStack` (`infrastructure/stage/stateless-stack.ts`) |
| Sonar KMS key, ingest and records buckets, table, knowledge base, guardrail                            | `OrcaSonarStatefulStack` (`infrastructure/stage/stateful-stack.ts`)   |
| The API and functions: Hono on Node.js 24                                                              | `app/`                                                                |
| Two pipelines, one per stack, in the same account: dev, then prod after approval once prod is deployed | `infrastructure/toolchain/`                                           |

Every route but `/health` and the API docs needs a Cognito ID token from an allowed app client. The contract is
[app/schema/openapi.yaml](app/schema/openapi.yaml), browsable on each stage at `/schema/swagger-ui/`, as on
[orcasonar.ccgcm.dev](https://orcasonar.ccgcm.dev/schema/swagger-ui/).

Both stages run in UniMelb's `umccr-intelligence-prod` account: dev now, and prod at `orcasonar.ccgcm.org` once its
sign-in and DNS exist. The pipelines `OrcaSonarStateful` and `OrcaSonarStateless` deploy the stage stacks
([deploy.md](docs/deploy.md)). The earlier deployment in UMCCR's accounts, at `sonar.prod.umccr.org`, keeps serving
docs.umccr.org until prod is live here, and is then retired.

## Documentation

| Page                                    | For                                                     |
| --------------------------------------- | ------------------------------------------------------- |
| [project.md](docs/project.md)           | purpose, callers, scope, status, open items, vocabulary |
| [design.md](docs/design.md)             | decisions and their reasons, diagrams, costs            |
| [architecture.md](docs/architecture.md) | what is deployed, the request flow, budget, privacy     |
| [guardrail.md](docs/guardrail.md)       | what the guardrail checks, how, and testing it          |
| [api.md](docs/api.md)                   | requests, the event stream, errors and limits           |
| [tech.md](docs/tech.md)                 | the stack, the layout, conventions for changing it      |
| [deploy.md](docs/deploy.md)             | deploying, manual steps per account, troubleshooting    |
| [runbook.md](docs/runbook.md)           | alarms, the budget, the model, the index                |

## Contract with the docs sites

| Interface     | Value                                                                                                                      |
| ------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Ingest bucket | in SSM as `/orcasonar/<stage>/ingest-bucket-name`, which `make ingest-dev` reads                                           |
| Releases      | each publish announces itself on `orcasonar-docs-<stage>`, OrcaSonar's event bus, which accepts frontend-unimelb's account |
| Writer        | the docs ingest pipeline, for the sites in `INDEXED_SITES`, and `make ingest-dev`, by hand; under `docs/` only             |
| Documents     | `docs/<slug>/<path>.md`, each with `<path>.md.metadata.json`: `doc_id`, `site`, `title`, `url`, `commit`, `updated`        |
| Citations     | link to the stage's docs site: both writers point the export's links at it, `https://docs.ccgcm.dev` in dev                |
| API URL       | `https://orcasonar.ccgcm.dev/api/v1` in dev, also in SSM as `/orcasonar/dev/api-url`; `SONAR_API_URLS` in frontend-unimelb |
| CORS          | `docs.ccgcm.dev` and `portal.ccgcm.dev` in dev; `docs.ccgcm.org` and `portal.ccgcm.org` in prod                            |

## Development

Node.js 24, pnpm through Corepack, and [pre-commit](https://pre-commit.com):

```sh
corepack enable
make install          # the pnpm workspace, app included, and the pre-commit git hook
make check-all        # dependency audit, formatting, lint and type checks, both packages
make test-all         # jest with cdk-nag for the infrastructure, vitest for the app
make dev              # the API on http://127.0.0.1:8787/api/v1, in memory, with no AWS access
make ingest-dev       # export the docs sites and upload them to dev's ingest bucket (docs/deploy.md)
```

`make dev` answers from sample passages with a scripted answer, so the chat panel can be developed against it:

```sh
curl -N -H 'Accept: text/event-stream' -H 'Content-Type: application/json' \
  -d '{"query":"How do I add a site?"}' http://127.0.0.1:8787/api/v1/chat
```

[docs/tech.md](docs/tech.md#commands) lists every command.

## Published site

`docs/` is published at <https://docs.ccgcm.dev/orcasonar/>, and its pages are in the knowledge base the chat panel
answers from. frontend-unimelb publishes it, and the docs ingest pipeline here indexes each release it publishes, from
the same commit ([deploy.md](docs/deploy.md#the-docs-ingest-pipeline)). docs.umccr.org's own pipeline also keeps publishing each push to `main`
that changes `docs/` or `docs-site.yml`, its settings, at <https://docs.umccr.org/orcasonar/>, until that site is
retired. [project.md](docs/project.md) is the front page, and a link from `docs/` to a file outside it opens the file
on GitHub. To preview, install the docs toolkit
([onboarding](https://docs.umccr.org/platform/onboarding/#2-add-the-settings)) and run its `serve` here.
