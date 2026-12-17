# Tech stack and conventions

How OrcaSonar is built and laid out, and the conventions for changing it, for a person or a coding agent. What the
project is for is in [project.md](project.md); what is deployed, in [architecture.md](architecture.md).

## The stack

| Part                  | What                                                                                                                       |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Language              | TypeScript `~5.9.3`, strict in both packages                                                                               |
| Runtime               | Node.js 24: Lambda's `nodejs24.x` on arm64, CodeBuild and GitHub Actions                                                   |
| Package manager       | pnpm through Corepack, at the version `packageManager` pins in `package.json` (12.25.1)                                    |
| Infrastructure        | AWS CDK: `aws-cdk-lib` `^2.269.0`, the `aws-cdk` CLI `^2.1141.0`, `constructs` `^10.8.0`                                   |
| Infrastructure checks | `cdk-nag` `^3.0.2`: the AwsSolutions pack, as a CDK validation plugin in the tests                                         |
| API                   | Hono `^4.12.27`, run by `@hono/aws-lambda` in Lambda and `@hono/node-server` locally                                       |
| Validation and tokens | zod `^4.4.3` for request bodies and the environment; `aws-jwt-verify` `^5.2.1` for Cognito ID tokens                       |
| AWS SDK               | v3, `^3.1141.0`: Bedrock runtime, agent runtime and agent, DynamoDB with `lib-dynamodb`, S3, SSM                           |
| Tests                 | Jest `^30.5.1` with ts-jest for the infrastructure; Vitest `^4.0.0` with `aws-sdk-client-mock` for the app                 |
| Lint, format, bundle  | ESLint `^9.39.5` with typescript-eslint; Prettier `^3.9.6`; esbuild `^0.28.2` through `NodejsFunction`; tsx for `make dev` |

The versions are the ranges in `package.json`; `pnpm-lock.yaml` pins what is installed, and the functions bundle
exactly that, the AWS SDK included. Everything runs in ap-southeast-2; the `au.` inference profiles also send model
calls to ap-southeast-4.

## Layout

```text
orcasonar/
├── app/                          # the API and the functions: ES modules, bundled into the Lambdas
│   ├── schema/openapi.yaml       # the API contract, served at /schema/openapi.json
│   └── src/
│       ├── app.ts                # the Hono app: routes, request validation, errors, CORS and the stream
│       ├── server.ts             # make dev: the app on 127.0.0.1:8787, with in-memory stores
│       ├── handlers/             # Lambda entry points: chat, query, audit, authorizer, ingest-mark, ingest-run,
│       │                         # ingest-dispatch
│       ├── services/             # the logic, behind interfaces, with no AWS imports
│       ├── aws/                  # the interfaces' AWS implementations; deps.ts wires them from the environment
│       ├── config/env.ts         # the functions' environment, parsed with zod
│       ├── lib/                  # the error shape, IDs, logging, paging and Melbourne time
│       └── testing/fakes.ts      # in-memory implementations, sample passages and a scripted answer
├── bin/deploy.ts                 # the CDK app, by -c deployMode=stage|stateful|stateless
├── infrastructure/
│   ├── environments.ts           # each stage's account and the pipelines': all umccr-intelligence-prod
│   ├── shared/                   # platform.ts (the account, the platform's SSM names) and git-commit.ts
│   ├── stage/                    # config.ts (settings per stage), constants.ts (names both stacks share),
│   │                             # stateful-stack.ts, stateless-stack.ts, api-docs.ts (OpenAPI JSON, Swagger UI),
│   │                             # docs-ingest.ts (the docs ingest pipeline, its builds' scripts),
│   │                             # stage-stacks.ts (a stage's two stacks without a pipeline: pnpm cdk-stage)
│   └── toolchain/                # the pipelines: deployment-pipeline.ts and a stack each
├── scripts/ingest-docs.sh        # make ingest-dev: export the docs sites and upload them to the ingest bucket
├── test/                         # Jest: the stage stacks with cdk-nag, cdk-stage's names, the pipelines
├── docs/                         # these pages, published at docs.ccgcm.dev/orcasonar/ (and docs.umccr.org)
└── .github/workflows/pr-tests.yml  # checks on pull requests and on main
```

The root package is the CDK app: CommonJS, run by ts-node and tested with Jest. `app/` runs in Lambda: ES modules,
bundled by esbuild and tested with Vitest. Each has its own `tsconfig.json`, ESLint and Prettier configuration, and
the root's leave `app/` out, so only `make check-all` and `make test-all` cover both.

## The app

- **Ports and adapters.** `services/` holds the logic behind small interfaces (`Retriever`, `Answerer`,
  `SpendStore`, `ConversationStore`, `RecordStore`, `AuditStore`, `DocumentStore`, `IngestState`, `Ingestion`) and
  imports nothing from AWS. `aws/` implements them, `aws/deps.ts` wires them from the environment, and
  `testing/fakes.ts` implements them in memory. A new AWS call goes in `aws/`, behind an interface, with a fake.
- **One app, three functions.** `createApp(deps)` in `app.ts` serves every route that needs a token: the chat function
  runs it with `streamHandle`, the query and audit functions with `handle`, and API Gateway picks the function per
  route. Tests run it on `fakeDeps()`, and `make dev` through `server.ts`.
- **Only the chat function has a model**: only its environment names `ANSWER_MODEL_ID`, and `answerer` is a factory.
- The authorizer and the three ingestion functions are plain Lambda handlers, without Hono.

| Function                 | Entry point                   | Invoked by                                                        | Memory and timeout  |
| ------------------------ | ----------------------------- | ----------------------------------------------------------------- | ------------------- |
| `ChatFunction`           | `handlers/chat.ts`            | `POST /api/v1/chat`, with response streaming                      | 1,024 MB, 5 minutes |
| `QueryFunction`          | `handlers/query.ts`           | `/search`, `/documents/{id}`, `/feedback`, `/chat/history…`       | 512 MB, 29 seconds  |
| `AuditFunction`          | `handlers/audit.ts`           | `/audit/…`, for the audit group only                              | 512 MB, 29 seconds  |
| `AuthorizerFunction`     | `handlers/authorizer.ts`      | API Gateway, as a TOKEN authorizer cached five minutes per token  | 256 MB, 10 seconds  |
| `IngestMarkFunction`     | `handlers/ingest-mark.ts`     | EventBridge: an object created or deleted under `docs/`           | 256 MB, 10 seconds  |
| `IngestRunFunction`      | `handlers/ingest-run.ts`      | EventBridge: every 15 minutes                                     | 256 MB, 30 seconds  |
| `IngestDispatchFunction` | `handlers/ingest-dispatch.ts` | EventBridge: a docs release announced on `orcasonar-docs-<stage>` | 256 MB, 15 seconds  |

All seven run outside a VPC. `NodejsFunction` bundles each to CommonJS for `node24`, minified with source maps, with
`externalModules: []`, so a function runs the AWS SDK the tests ran.

### Conventions in the code

- **Requests** are checked with a zod schema per body in `app.ts`; the first problem becomes `400 invalid-request`.
  The environment is parsed the same way, in `config/env.ts`.
- **Errors** are thrown as `ApiError(status, code, message, type?, details?)` from `lib/errors.ts`, in the shape
  `{"error": {"code", "message"}}`, plus `type` and `details` when given. Anything else thrown is logged and becomes
  `500 internal`, or `503 unavailable` when an answer fails.
- **The stream** is `meta`, `delta`…, `citations`, `done`; an `error` event ends it early. Errors are caught inside
  the stream's callback, not in `streamSSE`'s `onError`, after which Hono would also send the raw error message, with
  account IDs and ARNs, as a second `error` event.
- **The caller** comes from `requestContext.authorizer`: `sub`, `clientId`, `email` and `groups` (space-separated).
  Only `server.ts` sets `devCaller`.
- **Logs** are one JSON line per event through `log()` (`lib/log.ts`), with an `outcome`, and never hold the question,
  the answer, the email or a token: `errorDetail(error, [question, answer])` cuts both out of an error's message.
- **Refused tokens** are logged as `token-refused` with a `reason`. `aws/cognito.ts` reads the reason from the class of
  the error `aws-jwt-verify` threw, never its name, which minifying changes. A token naming another pool's issuer is
  refused with `ParameterValidationError` before its signature is checked, so it counts as `invalid`.
- **The audit log** is read only by members of the groups in `AUDIT_GROUP`, comma-separated, or by everyone where it
  is `*` alone; only the audit function is given it. Each read is
  logged as `audit-read` with the viewer's `sub`, never with what it returned.
- **History** is always the token's own `sub`, never a parameter, and maps audit entries field by field, so nothing
  the audit log adds (email, client, cost, tokens, model, guardrail) reaches it.
- **The guardrail** checks the question and the answer ([guardrail.md](guardrail.md)). Its trace, read to tell a
  masked answer from a blocked one, holds the unmasked values: never log or keep it.
- **Writes after an answer** are best-effort: a turn, record or audit entry that fails is logged as `write-error`, and
  `done` still follows.
- **Time** for the budget is Melbourne's (`lib/time.ts`); records are filed by UTC date.
- **IDs** are `c_` (conversation) and `x_` (exchange) and 32 hex characters (`lib/ids.ts`), and requests are checked
  against that pattern.

### Log outcomes are an interface

Alarms count `outcome` values through metric filters, and the runbook's query filters on them, so a renamed outcome
silently stops its alarm.

| `outcome`                                                  | Logged by                                                                                          | Counted by                                                 |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `answered`, `not-covered`                                  | the chat function, for each answer                                                                 |                                                            |
| `stream-error`, `answer-error`                             | the chat function, with the error's `code`                                                         | `AnswersFailedAlarm`, when `code` is `unavailable`         |
| `error`                                                    | any API function: an unexpected error                                                              | `AnswersFailedAlarm`, for the chat function's              |
| `settle-error`, `write-error`                              | the chat function, after an answer                                                                 | `WritesFailedAlarm`                                        |
| `audit-read`                                               | the audit function, for each read                                                                  |                                                            |
| `parameter-error`                                          | the chat function, when SSM cannot be read                                                         |                                                            |
| `over-limit`                                               | the chat function, with `caller`, `limit`                                                          | `MonthlyBudgetNearlySpentAlarm`, `CallerCapSpentAlarm`     |
| `token-refused`                                            | the authorizer, with its `reason`                                                                  |                                                            |
| `started`, `job-running`, `job-complete`                   | the ingest run function                                                                            |                                                            |
| `job-failed`                                               | the ingest run function                                                                            | `IngestJobsFailedAlarm`                                    |
| `accepted`, `ignored-not-indexed`, `ignored-older-release` | the dispatch function, for each announcement                                                       |                                                            |
| `rejected-invalid`                                         | the dispatch function, with its `reason`                                                           | `DocsAnnouncementsRejectedAlarm`                           |
| `start-failed`                                             | the dispatch function, when the release check or the start fails, with its `error`, then it throws | `IngestDispatchErrorsAlarm`, through the function's errors |

`over-limit` is logged once a day for each caller and once a month for the month, by the first answer asked once spend
has reached the `limit`: `caller`, the daily cap, or `month`, 95% of the month's budget. It carries `spentUsd` and
`limitUsd`, and the answer goes ahead. `CallerCapSpentAlarm` counts it when `limit` is `caller`, and
`MonthlyBudgetNearlySpentAlarm` when it is `month`.
`token-refused` names its `reason`: `expired`, `wrong-client`, `invalid`, `keys-unavailable` or `unexpected`.
`job-complete` carries the job's counts, `documentsFailed` and `metadataMissing` among them. No alarm counts those two
outcomes: the runbook's queries find them. Of the alarms, only the two on `over-limit` notify anyone, and only once the
stage names an alerts topic ([deploy.md](deploy.md#alerts)).

The query and audit functions' failures reach `ApiServerErrorsAlarm`, which counts the API's 5XX responses.

### Where the app keeps state

The Sonar table, `OrcaSonarTable-<stage>`, is one DynamoDB table keyed `pk` and `sk`, paid per request and encrypted
with the Sonar key. Items expire through `expiresAt`, in seconds since the epoch.

| Item                                  | `pk`                 | `sk`                                                | Expires                        |
| ------------------------------------- | -------------------- | --------------------------------------------------- | ------------------------------ |
| a caller's spend today                | `spend`              | `caller#<sub>#<YYYY-MM-DD>`                         | 40 days after its last change  |
| the month's spend                     | `spend`              | `month#<YYYY-MM>`                                   | 400 days after its last change |
| a conversation's turn                 | `conversation#<c_…>` | `turn#<ISO time>`, with `owner`                     | after 30 days                  |
| an exchange in the audit log          | `audit#<c_…>`        | `<ISO time>#<x_…>`, with `auditPk`                  | after 30 days                  |
| the stale mark                        | `ingest`             | `stale`, with `at` and `revision`                   | never                          |
| the job started for the mark          | `ingest`             | `job`, with `jobId` and `revision`                  | never                          |
| a site's newest docs release accepted | `ingest`             | `release#<slug>`, with `release`, `commit` and `at` | never                          |
| a site's newest docs release written  | `ingest`             | `written#<slug>`, with `release`, `commit` and `at` | never                          |

- The two spend counters change together in one transaction. A hold is never refused: a caller's or the month's
  counter over its limit gets `overAt`, set only where it is not set yet, so that one answer logs `over-limit` for it.
- Index `audit-by-time` (`auditPk`, always `exchange`, and `at`) lists audit entries by time. The audit routes filter
  as they read, so they read the whole window, which the budget keeps to about a hundred entries a day.
- Index `audit-by-caller` (`callerId`, `at`) lists one caller's entries for their history. It projects only
  `conversationId`, `question` and `outcome`, and only the query function may query it.
- A table update can create or delete one index at most, and a projection cannot change, so each needs a deploy of
  its own. An index must be `ACTIVE` before the stateless code that queries it deploys; CloudFormation does not wait.

The records bucket holds `records/date=YYYY-MM-DD/<exchangeId>.json` and `feedback/date=YYYY-MM-DD/…`, both deleted
after 30 days, and `eval-set/`, which is kept.

## The infrastructure

`bin/deploy.ts` synthesizes what `-c deployMode` names, and throws without it. `pnpm cdk-stateful …` and
`pnpm cdk-stateless …` build one toolchain stack each, `OrcaSonarStatefulStack` and `OrcaSonarStatelessStack`, holding
the pipelines `OrcaSonarStateful` and `OrcaSonarStateless`, which build their stage stack for each stage in
`DEPLOYED_STAGES`, dev only for now, at `<toolchain stack>/DeploymentPipeline/<Dev|Prod>/<stack>`. `pnpm cdk-stage …`
builds the same stage stacks without a pipeline, at `Dev/OrcaSonarStatefulStack` and `Dev/OrcaSonarStatelessStack`, to
deploy by hand in an emergency. Both give a stage's stacks the same names, `Dev-OrcaSonarStatefulStack` and
`Dev-OrcaSonarStatelessStack` (`stageStackName`), so each updates what the other deployed ([deploy.md](deploy.md)).

SSM is the interface between the stacks: the stateful stack writes `/orcasonar/<stage>/…` (`ssmParameters` in
`constants.ts`), and the stateless stack reads them when it deploys, with the platform's parameters under the same
prefix (`platformParameters` in `shared/platform.ts`), which `umccr/infrastructure-unimelb` writes
([deploy.md](deploy.md#parameters)). Both stages share one account, so every name that must be unique there carries the
stage. Settings per stage are in `infrastructure/stage/config.ts`: change them there, not in a stack.

| Setting                      | dev                                                                        | prod                                                                       |
| ---------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `DOCS_ORIGINS`, for CORS     | `https://docs.ccgcm.dev`                                                   | `https://docs.ccgcm.org`                                                   |
| `PORTAL_ORIGINS`, for CORS   | `https://portal.ccgcm.dev`                                                 | `https://portal.ccgcm.org`                                                 |
| `ALLOWED_CLIENTS`            | `docs`, `portal`: their IDs are `/orcasonar/dev/cognito/client_ids/<name>` | the same, under `/orcasonar/prod/`                                         |
| `ANSWER_MODEL_ID`            | `au.anthropic.claude-haiku-5-5`                                            | the same                                                                   |
| `ALLOWED_MODEL_IDS`          | the answer model and `au.anthropic.claude-sonnet-5-5`                      | the same                                                                   |
| `MODEL_REGIONS`              | ap-southeast-2, ap-southeast-4                                             | the same                                                                   |
| `MONTHLY_BUDGET_USD`         | 10                                                                         | 50                                                                         |
| `MONTHLY_WARNING_SHARE`      | 0.95                                                                       | 0.95                                                                       |
| `CALLER_DAILY_USD`           | 1                                                                          | 1                                                                          |
| `AUDIT_GROUP`                | `admin,devs`                                                               | `admin`                                                                    |
| `ACCESS_LOGS`                | on                                                                         | on                                                                         |
| `ALERT_EMAILS`               | none yet                                                                   | none yet                                                                   |
| `ALERTS_TOPIC_NAMES`         | none yet, so no alarm notifies anyone                                      | none yet                                                                   |
| Data when a stack is deleted | deleted                                                                    | kept (`RETAIN_ON_UPDATE_OR_DELETE`), and the table has deletion protection |
| Log retention                | one month                                                                  | three months                                                               |

Prod is configured but not deployed: adding it to `DEPLOYED_STAGES` is what creates its stacks. Before changing a
stack:

- **Open routes never reach a function.** `/api/v1/health` and the two `/schema/` routes are mock integrations built
  by `staticGet` in `stateless-stack.ts`, with the body base64-encoded in the mapping template so that `$` and `#` are
  never template syntax; synth refuses a body over API Gateway's 300 KB template limit.
- **API Gateway's own errors** are gateway responses in the API's error shape, with CORS headers so that the browser
  shows them to the panel.
- **The guardrail is versioned by its policies' hash**, and the chat function reads the version from SSM
  ([guardrail.md](guardrail.md#change-the-guardrail)).
- **The chat role may call only the allowed models**, the `ALLOWED_MODEL_IDS` profiles and the models behind them in
  `MODEL_REGIONS`, and the stack refuses an `ANSWER_MODEL_ID` outside that list.

## Pipelines and CI

**GitHub Actions** (`.github/workflows/pr-tests.yml`) runs on pull requests to `main` and on pushes to it, with
actions pinned by commit SHA, read-only permissions and no persisted credentials:

| Job                                  | Runs                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------ |
| Infrastructure tests, lint and synth | `make check`, with `no-commit-to-branch` skipped; `make test`; `make cdk-synth`      |
| App tests, lint and type checks      | `cd app && pnpm check && pnpm test`                                                  |
| Secrets scan                         | detect-secrets over every tracked file but the lockfile, against `.secrets.baseline` |

**The pipelines** are self-mutating CDK pipelines (CodePipeline V2), one per stack, built by
`infrastructure/toolchain/deployment-pipeline.ts`, adapted from OrcaBus's `DeploymentStackPipeline` so that nothing is
named for OrcaBus ([diagram](design.md#deploying)). They run in `umccr-intelligence-prod`, beside the stages, and
build `umccr/orcasonar` at `PIPELINE_BRANCH` (`infrastructure/stage/config.ts`) through the `umccr` organisation's
GitHub connection, shared from UniMelb's toolchain account and named by `/github-connections/umccr/arn`. Since they
deploy in their own account, their artifacts need no KMS key of their own: the bucket uses the account's AWS-managed
S3 key. Each deploys the stages in `DEPLOYED_STAGES`, dev only for now; prod adds its stage, after the
`PromoteToProd` approval. Steps run on CodeBuild's ARM Amazon Linux 2023 image with Node.js 24 and install with
`pnpm install --frozen-lockfile --ignore-scripts`. The stateful pipeline tests with `pnpm test`; the stateless one adds
`cd app && pnpm check && pnpm test`. A failed run posts to the alerts Slack channel once `PIPELINE_NOTIFICATIONS` is
on; it is off until the account has the channel.

## Commands

| Command           | What it does                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| `corepack enable` | once, so that `pnpm` is the version `package.json` names                                               |
| `make install`    | installs the workspace from the lockfile, and the git hook that runs pre-commit                        |
| `make check`      | `pnpm audit` for the whole workspace, Prettier and ESLint outside `app/`, then every pre-commit hook   |
| `make check-all`  | `make check`, and the app's type check, lint and format check                                          |
| `make test`       | the infrastructure tests: `tsc --noEmit`, then Jest with cdk-nag                                       |
| `make test-all`   | `make test`, and the app's Vitest tests                                                                |
| `make cdk-list`   | the stage stacks `pnpm cdk-stage` deploys, then both toolchain stacks and the stage stacks each builds |
| `make cdk-synth`  | synthesizes the stage stacks, then both toolchain stacks, and with them every stage stack              |
| `make ingest-dev` | exports the docs sites and uploads them to dev's ingest bucket; `DRY_RUN=1`, `BUILD_ONLY=1`, `SITES=`  |
| `make dev`        | the API on `http://127.0.0.1:8787/api/v1`, in memory, with no AWS access; `PORT` changes the port      |
| `make fix`        | Prettier and ESLint fixes, in both packages                                                            |
| `make audit-fix`  | `pnpm audit --fix`: overrides that force patched versions                                              |
| `make clean`      | removes `cdk.out`                                                                                      |

Run `make check-all && make test-all` before pushing. One test file: `pnpm exec jest test/stage.test.ts` at the root,
or `pnpm exec vitest run src/services/budget.test.ts` in `app/`. `make dev` allows CORS from
`http://127.0.0.1:8000` and `http://localhost:8000`, for a docs site served locally.

## Tests

- **The infrastructure tests** in `test/` build both stage stacks for dev and prod and assert on their templates: only
  `/health`, the API docs and CORS preflight are open, every Lambda integration is behind the authorizer, the chat role
  can call only the Australian profiles, the WAF body rules only count, every name carries the stage, the alias record
  goes through the DNS account's delegation role, and only spend over a limit tells the alerts topic, as it fires, once
  the stage names one. `test/stage-stacks.test.ts` checks the names, account and order `pnpm cdk-stage` deploys with.
  `test/deployment-pipeline.test.ts` checks the pipeline construct: its stages and approval, its trigger, the shared
  connection and the source's permissions on it, the artifacts' encryption, and that nothing is named for OrcaBus.
  `test/toolchain.test.ts` checks the two pipelines: their names, branch and connection, dev only, and no Slack.
- **cdk-nag** v3 runs as a validation plugin, so an unacknowledged finding fails synth. The accepted AwsSolutions
  rules are in `ACCEPTED_RULES` in `test/stage.test.ts`, each with its reason; `test/cdk-nag-helpers.ts` explains v3's
  acknowledgements.
- **The app tests** run the Hono app on `fakeDeps()` for the routes, the stream and the budget, and test the AWS
  adapters against `aws-sdk-client-mock`. `openapi.test.ts` fails when `openapi.yaml` and `ROUTES` disagree, or an
  error code is missing from the contract.
- No test calls AWS. Test names are sentences that say what the code does, such as "keeps the whole hold when the
  answer fails after the model accepted the request".

## Style and safety

- **Prettier**, the same in both packages: 100 columns, single quotes, semicolons, ES5 trailing commas, two spaces. It
  formats Markdown and its tables too, and `make check` fails on any file it would change. Prose in `docs/` is wrapped
  by hand at about 120 columns.
- **ESLint**: typescript-eslint's recommended rules. The app requires `import type` for types; the root warns on
  unused names unless they start with `_`. **TypeScript** is strict, and the app adds `noUncheckedIndexedAccess`.
- **Comments** say why, in full sentences, on exported names and anything surprising, and name the document or
  finding behind a choice.
- **Docs** are plain British English, with AWS's names as AWS spells them (authorizer). Dates are absolute, and a
  fact checked in an account says where and when, as in "dev, 2026-10-15".
- **pre-commit** blocks commits to `main`, `master` and `release/*`, AWS credentials, private keys, large files,
  invalid YAML, trailing whitespace and missing final newlines, and runs detect-secrets, ESLint and Prettier. Work on
  a branch and open a pull request.
- **Never commit** a real ARN, bucket name, token or a person's email address. Account IDs appear only in
  `infrastructure/shared/platform.ts`; deployed names come from SSM. `ALERT_EMAILS` takes
  team addresses only.
- **Subresource Integrity hashes** look like secrets to detect-secrets: mark them `// pragma: allowlist secret`, as
  `api-docs.ts` does.
- **Dependency build scripts** are off (`allowBuilds` in `pnpm-workspace.yaml`, and `--ignore-scripts` in the
  pipelines). The workspace ignores two advisories with no fix that reach only the infrastructure tests' Jest:
  GHSA-hp3w-g68c-fv3c (`sprintf-js`) and GHSA-gcqx-w48m-w2h4 (`deepmerge`). Remove each once a fix exists.

## Change these together

| When you change                                                                    | Also change                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a model in `ANSWER_MODEL_ID` or `ALLOWED_MODEL_IDS`                                | its rates in `MODEL_PRICES` (`app/src/services/pricing.ts`), in US dollars per million tokens at the `au.` price, or the budget prices it as the most expensive model. Accept its agreement in the account first ([runbook](runbook.md#move-to-another-claude-model)).                                                                                                      |
| the model, the prompt or retrieval                                                 | compare the answers on `eval-set/` before the change reaches readers                                                                                                                                                                                                                                                                                                        |
| a route                                                                            | `ROUTES` in `app/src/app.ts`, `app/schema/openapi.yaml`, the method in `stateless-stack.ts` and [api.md](api.md). A route without a token must be a mock integration.                                                                                                                                                                                                       |
| an error code                                                                      | `ErrorCode` in `app/src/lib/errors.ts`, the enum in `openapi.yaml`, `GATEWAY_ERRORS` in `stateless-stack.ts` if API Gateway can return it, and [api.md](api.md#errors)                                                                                                                                                                                                      |
| an error type                                                                      | `ErrorType` in `app/src/lib/errors.ts`, the `type` enum in `openapi.yaml`, and [api.md](api.md#errors)                                                                                                                                                                                                                                                                      |
| a limit per request: question length, history, passages or answer tokens           | keep `ANSWER_HOLD_USD` (`app/src/services/budget.ts`) above the most an answer can then cost, and update `openapi.yaml` and [api.md](api.md#limits). `/chat`'s question stays within the 1,000 characters the grounding check reads                                                                                                                                         |
| a log `outcome`                                                                    | the metric filters in `stateless-stack.ts`, and the query in [runbook.md](runbook.md#an-alarm-fired)                                                                                                                                                                                                                                                                        |
| the audit index                                                                    | `AUDIT_INDEX` in both `app/src/aws/dynamodb.ts` and `infrastructure/stage/constants.ts`. Deploy the stateful stack, and wait until a new index is `ACTIVE`, before the stateless stack that queries it.                                                                                                                                                                     |
| the guardrail's policies                                                           | the policy table in [guardrail.md](guardrail.md#what-it-checks), and follow [its steps](guardrail.md#change-the-guardrail): stateful first, then the stateless stack, the tests, and deleting old versions                                                                                                                                                                  |
| the knowledge base or its data source                                              | check the stateful diff for a replacement: a new knowledge base starts empty, so start an ingestion job after the deploy                                                                                                                                                                                                                                                    |
| a calling app                                                                      | its client's name in `ALLOWED_CLIENTS` and its hosts in `DOCS_ORIGINS` or `PORTAL_ORIGINS` (`infrastructure/stage/config.ts`), and its ID under `/orcasonar/<stage>/cognito/client_ids/`, which `umccr/infrastructure-unimelb`'s `umccr-intelligence/orcasonar-<stage>` writes. Its Content-Security-Policy must allow the stage's API host, such as `orcasonar.ccgcm.dev`. |
| the account, or the name of a parameter the platform writes                        | `infrastructure/shared/platform.ts` (`ACCOUNTS`, `platformParameters`), and the `umccr-intelligence/orcasonar-<stage>` unit in `umccr/infrastructure-unimelb`                                                                                                                                                                                                               |
| a docs host                                                                        | `DOCS_ORIGINS` here, in step with the docs site's hosts in `umccr/frontend-unimelb`                                                                                                                                                                                                                                                                                         |
| the API's hostname (`/orcasonar/<stage>/hostname`) or base path (`API_BASE_PATH`)  | `SONAR_API_URLS` in `umccr/frontend-unimelb`'s `lib/docs/infra/config.ts`, which the chat panel and its Content-Security-Policy use, and the hostname and its certificate in `umccr-intelligence/orcasonar-<stage>`                                                                                                                                                         |
| a stage stack's name (`stageStackName`)                                            | nothing else, but only before the first deploy: renaming the stateful stack creates a new, empty knowledge base and new buckets, and the pipelines take over the stacks by name                                                                                                                                                                                             |
| `/orcasonar/<stage>/ingest-bucket-name`, the `docs/` prefix or the export's layout | `scripts/ingest-docs.sh`, which `make ingest-dev` runs, and `EXPORT_COMMAND` and `INGEST_COMMAND` in `infrastructure/stage/docs-ingest.ts`                                                                                                                                                                                                                                  |
| a docs site, or its slug                                                           | `INDEXED_SITES` in `infrastructure/stage/config.ts` and `site_source` in `scripts/ingest-docs.sh`, which a test keeps in step, in step with `umccr/frontend-unimelb`'s `lib/docs/infra/sites.ts`                                                                                                                                                                            |
| the docs release announcement: its source, detail type, fields or bus              | `app/src/services/docs-ingest.ts` and `infrastructure/stage/docs-ingest.ts` here, and frontend-unimelb's publish step and forwarding rule, together; the bus's name is fixed once frontend-unimelb forwards to it                                                                                                                                                           |
| the docs ingest pipeline's variables                                               | `DOCS_INGEST_PIPELINE_VARIABLES` in `infrastructure/stage/docs-ingest.ts` and `FETCH_VARIABLES` in `app/src/aws/codebuild.ts`                                                                                                                                                                                                                                               |
| a pipeline's push filters                                                          | keep each list to 8 patterns, CodePipeline's limit (`MAX_TRIGGER_FILE_PATHS`); the pipeline construct refuses more                                                                                                                                                                                                                                                          |
| the Swagger UI version                                                             | both of its hashes in `api-docs.ts`, with the command in the comment there                                                                                                                                                                                                                                                                                                  |

## Deliberate, though it can look wrong

Each of these has a reason. Check it before changing one.

| What                                                                                                                                                            | Why                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The two default gateway responses keep the construct IDs they had before they had bodies.                                                                       | CloudFormation updates them in place; replacing one would reset it to API Gateway's default.                                                                                                                             |
| The `docs` data source has no `metadataFilesPrefix`.                                                                                                            | With one, the connector looks for `<prefix><document key>.metadata.json`: `docs/` sent it to `docs/docs/…`, so citations lost their titles and links, and no `site` filter matched.                                      |
| The data source names `bucketOwnerAccountId`, for a bucket in its own account.                                                                                  | The connector refuses a null value, although its documentation says it is needed only for a bucket in another account.                                                                                                   |
| `ConverseStream` gets no `temperature` or other sampling parameter.                                                                                             | Claude Haiku 5.5 and Sonnet 5.5 refuse any but their defaults; the prompt and the grounding check keep answers to the passages.                                                                                          |
| Thinking stays on, at `ANSWER_EFFORT` (`medium`), and none of it is shown.                                                                                      | Claude Haiku 5.5 and Sonnet 5.5 think by default, and less effort is how to make them think less: Sonnet 5.5 refuses thinking turned off. Thinking counts towards `MAX_ANSWER_TOKENS`.                                   |
| An answer the model declines is `503 unavailable`, of type `model-declined`, rather than a code of its own.                                                     | A new code changes every client's handling of codes; an optional `type` adds to the contract without breaking it. The log's `stream-error` line has the type as `error`, and the `details`.                              |
| Four common rules only count: `GenericLFI_BODY`, `GenericRFI_BODY`, `CrossSiteScripting_BODY`, `EC2MetaDataSSRF_BODY`.                                          | They blocked questions about `../` links, HTML and internal addresses in dev (2026-10-21). A question is text for the model, never a path, page or address the API opens.                                                |
| The chat role has no AWS Marketplace permissions.                                                                                                               | A service role must not accept licence terms or start billing for UniMelb; an administrator accepts each model's agreement by hand.                                                                                      |
| Every name that must be unique in the account carries the stage: `Dev-…` stacks, `/orcasonar/dev/`, `alias/orcasonar-dev`, `OrcaSonarApi-dev`, `OrcaSonar/dev`. | Both stages run in `umccr-intelligence-prod`. The metric filters publish without dimensions, so two stages in one namespace would add into the same metrics, and each stage's alarms would fire on the other's failures. |
| `/health` is a mock integration, not a function.                                                                                                                | Security Hub flagged a function reachable through API Gateway without authorisation.                                                                                                                                     |
| The authorizer allows every route of the stage.                                                                                                                 | API Gateway caches its answer five minutes per token, not per route.                                                                                                                                                     |
| A REST API, not the HTTP API the OrcaBus services use.                                                                                                          | HTTP APIs cannot stream, and stop at 30 seconds.                                                                                                                                                                         |
| The functions run outside a VPC.                                                                                                                                | They call only AWS APIs; Bedrock VPC endpoints would cost about $35 to $40 a month, nearly doubling the budget, so they wait for a security review that asks.                                                            |
| Prod's data is `RETAIN_ON_UPDATE_OR_DELETE`, not `RETAIN`.                                                                                                      | After a failed first create, a kept resource would be an orphan, and its fixed name, such as the table's or the key alias, would block the retry.                                                                        |
| `/chat` takes a question of 1,000 characters, `/search` one of 2,000.                                                                                           | The guardrail's grounding check refuses a longer query ([guardrail.md](guardrail.md#limits-and-cost)); Search has no guardrail.                                                                                          |
| Replaced guardrail versions are kept.                                                                                                                           | Running functions use the old version until they read the new one, and the stateless stack names it as their fallback until its next deploy.                                                                             |
| Spend is read with three consistent `GetItem` calls, not one batch.                                                                                             | A throttled batch can come back without some counters, which would read as nothing spent.                                                                                                                                |
| `/documents/{id}` does not decode its ID.                                                                                                                       | Hono has decoded it already; decoding it again would change or refuse IDs that contain `%`.                                                                                                                              |
| The budget backstop filters on `Amazon Bedrock`; `ALERT_EMAILS` is empty and no stage names an alerts topic; `MIN_SCORE` is 0.                                  | Open items waiting on a check or a decision, not oversights: [project.md](project.md#open-items).                                                                                                                        |
