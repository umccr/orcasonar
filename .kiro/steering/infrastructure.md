---
inclusion: fileMatch
fileMatchPattern: ['infrastructure/**', 'bin/**', 'test/**', 'cdk.json']
---

# Working in `infrastructure/`, `bin/` and `test/`

The CDK app is CommonJS, run by ts-node, and tested with Jest and cdk-nag. Run `make check && make test`, and
`make cdk-synth` when a stack changes.

## How the stacks fit together

- `bin/deploy.ts` synthesizes one mode per run, chosen by `-c deployMode=stage|stateful|stateless`. Without it the
  app throws.
- `stateful` and `stateless` (`pnpm cdk-stateful …`, `pnpm cdk-stateless …`) each build a toolchain stack,
  `OrcaSonarStatefulStack` or `OrcaSonarStatelessStack`: a self-mutating CDK pipeline, `OrcaSonarStateful` or
  `OrcaSonarStateless`, in the same account, that builds its stage stack for each stage in `DEPLOYED_STAGES` at
  `<toolchain stack>/DeploymentPipeline/<Dev|Prod>/<stack>`. It builds `PIPELINE_BRANCH` through the shared GitHub
  connection that `/github-connections/umccr/arn` names. Only dev is deployed today.
- `stage` (`pnpm cdk-stage …`) builds the same stage stacks without a pipeline, as `Dev/<stack>`, to deploy by hand in
  an emergency.
- Both stages run in one account, `umccr-intelligence-prod`, so each stage stack's name carries its stage
  (`stageStackName`): `Dev-OrcaSonarStatefulStack`, `Dev-OrcaSonarStatelessStack`, and `Prod-…` later. They are
  tagged `umccr-org:Product: OrcaSonar`.
- SSM is the interface between them, under `/orcasonar/<stage>/`. The stateful stack writes OrcaSonar's own
  parameters (`ssmParameters` in `constants.ts`); the stateless stack reads them at deploy time and writes
  `/orcasonar/<stage>/api-url`. It also reads the platform's parameters (`platformParameters` in
  `infrastructure/shared/platform.ts`): the hostname, certificate, DNS zone and delegation role, user pool and app
  clients, which `umccr/infrastructure-unimelb` writes. The stateful stack always deploys first.
- Per-stage settings live in `infrastructure/stage/config.ts` (`DEPLOYED_STAGES`, `DOCS_ORIGINS`, `PORTAL_ORIGINS`,
  `ALLOWED_CLIENTS`, `ANSWER_MODEL_ID`, `ALLOWED_MODEL_IDS`, `MODEL_REGIONS`, `MONTHLY_BUDGET_USD`, `CALLER_DAILY_USD`,
  `ACCESS_LOGS`, `ALERT_EMAILS`, `ALERTS_TOPIC_NAMES`, `AUDIT_GROUP`). Change a setting there, not in a stack.
- In prod, data is `RETAIN_ON_UPDATE_OR_DELETE` and the table has deletion protection; in dev it is deleted with the
  stack.

## Patterns to keep

- **Open routes never reach a function.** `/api/v1/health`, `/schema/openapi.json` and `/schema/swagger-ui/` are mock
  integrations built by `staticGet` in `stateless-stack.ts`, with the body base64-encoded in the mapping template.
  Every Lambda integration has the authorizer. The test "reaches a function only through the authorizer" enforces it.
- **API Gateway's own errors** are gateway responses in the API's error shape, with CORS headers.
- **The API's alias record** goes into the hostname's zone in `umccr-dns-prod`, through the delegation role
  (`CrossAccountRoute53RecordSet`).
- **The guardrail is versioned by its policies' hash.** A policy change publishes a new version and writes it to
  `/orcasonar/<stage>/guardrail-version`. Replaced versions are kept until the clean-up in `docs/guardrail.md`.
- **The chat role may call only the allowed models**: the `ALLOWED_MODEL_IDS` profiles and the models behind them in
  `MODEL_REGIONS`. The stack refuses an `ANSWER_MODEL_ID` not in that list. The chat role has no Marketplace
  permissions.
- **Nothing is named for OrcaBus** in the pipeline construct; `test/deployment-pipeline.test.ts` checks it.
- **cdk-nag findings** fail synth unless acknowledged. Accepted AwsSolutions rules are in `ACCEPTED_RULES` in
  `test/stage.test.ts`, each with its reason; adding one needs a reason there too. `test/cdk-nag-helpers.ts` explains
  v3 acknowledgements.
- **Tests** build both stage stacks for dev and prod and assert on the templates: only the open routes and CORS
  preflight are unauthenticated, the chat role can call only the `au.` profiles, the WAF body rules only count, and
  only `MonthlyBudgetNearlySpentAlarm` and `CallerCapSpentAlarm` notify, as they fire, and only once the stage names
  its alerts topic (`AwsChatBotTopic-alert-<stage>`) in `ALERTS_TOPIC_NAMES`. `test/stage-stacks.test.ts` checks the
  stacks `pnpm cdk-stage` builds.

## Deliberate, though it can look wrong

Do not "fix" these without checking `docs/tech.md#deliberate-though-it-can-look-wrong` and asking the user.

- The two default gateway responses keep their original construct IDs (replacing one resets it).
- The `docs` data source has no `metadataFilesPrefix` (with one, metadata is looked up in the wrong place).
- The data source names `bucketOwnerAccountId` for a bucket in its own account (the connector refuses null).
- Four AWS common rules only count: `GenericLFI_BODY`, `GenericRFI_BODY`, `CrossSiteScripting_BODY`,
  `EC2MetaDataSSRF_BODY` (they blocked legitimate questions in dev, 2026-10-21).
- A REST API, not an HTTP API (HTTP APIs cannot stream and stop at 30 seconds).
- The authorizer allows every route of the stage (its answer is cached per token, not per route).
- The functions run outside a VPC (Bedrock VPC endpoints would nearly double the budget).
- Prod data is `RETAIN_ON_UPDATE_OR_DELETE`, not `RETAIN` (a failed first create would leave orphans blocking retry).
- Resource names carry the stage: stack names, the key alias, the API's name and the metric namespace
  (`OrcaSonar/<stage>`), because both stages share an account and the metric filters publish without dimensions.
- The budget backstop filters on `Amazon Bedrock`, `ALERT_EMAILS` is empty, no stage names an alerts topic and
  `MIN_SCORE` is 0: open items awaiting a decision (`docs/project.md#open-items`), not oversights.

## Care when changing

- **Knowledge base or data source**: some property changes replace the knowledge base, which then starts empty.
- **A table index**: one create or delete per update, projections are immutable, and CloudFormation does not wait for
  `ACTIVE`.
- **Account IDs** appear only in `infrastructure/shared/platform.ts`.
- **The stateful stack's name** is fixed once deployed: renaming it creates a new, empty knowledge base and new
  buckets.
