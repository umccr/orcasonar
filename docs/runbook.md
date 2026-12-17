# Runbook

Operating OrcaSonar, in UniMelb's `umccr-intelligence-prod` account. Deploying it is in [deploy.md](deploy.md):
changes are pull requests, which the pipelines deploy to dev once merged. The examples are dev's: its
parameters are under `/orcasonar/dev/` and its API is at `https://orcasonar.ccgcm.dev/api/v1`.

## An alarm fired

Only `MonthlyBudgetNearlySpentAlarm` and `CallerCapSpentAlarm` can tell anyone: they publish to the stage's alerts
topic, which AWS Chatbot posts to the stage's Slack channel (`alert-dev` or `alert-prod`), as they fire, and say
nothing as they clear. **No stage has that topic yet** ([alerts](deploy.md#alerts)), so until the account has its
Slack channels, every alarm only changes state in CloudWatch: look there. The others never notify anyone: the
logs below, and the audit log for answers, say what failed. An alarm's name starts with the stack's,
`Dev-OrcaSonarStatelessStack-`, then the alarm's name below. Those in `ALARM` now:

```sh
aws cloudwatch describe-alarms --alarm-name-prefix Dev-OrcaSonarStatelessStack --state-value ALARM \
  --query 'MetricAlarms[].[AlarmName, StateReason]' --output table
```

| Alarm                                                                 | What it means                                                                                                                                                                                                                                                                          | Where to look                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AnswersFailedAlarm`                                                  | Three answers failed within 15 minutes: readers saw "The answer stopped early", "The model declined to answer this question" or another error.                                                                                                                                         | The chat function's log lines with `outcome` `stream-error`, `answer-error` or `error`, whose `error` and `detail` name the call that failed and why; the usual causes are in [troubleshooting](deploy.md#troubleshooting). When the model gave no answer, `error` is `model-declined` (its safety checks declined the question) or `answer-empty` (it wrote nothing, as when thinking used the whole length limit), and `details` has the model and Bedrock's `stopReason`. |
| `WritesFailedAlarm`                                                   | A reader got an answer, but its cost could not be settled (`settle-error`), or its turn, record or audit entry could not be saved (`write-error`; `write` says which).                                                                                                                 | The chat function's logs. An unsettled answer keeps its whole hold; a lost turn leaves the next follow-up without it; a lost record leaves the exchange out of evaluation, and a lost audit entry out of the audit log.                                                                                                                                                                                                                                                      |
| `ApiServerErrorsAlarm`                                                | Three 5XX responses within 15 minutes: searches, documents, feedback, history or audit reads that failed, or answers that failed before they started streaming.                                                                                                                        | The query and audit functions' log lines with `outcome` `error`, and the chat function's for answers.                                                                                                                                                                                                                                                                                                                                                                        |
| `ChatErrorsAlarm`, `QueryErrorsAlarm`, `AuditErrorsAlarm`             | A function crashed or timed out; its own errors are answered, so they never count here.                                                                                                                                                                                                | The function's logs, and its `Duration` against its timeout.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MonthlyBudgetNearlySpentAlarm`                                       | This month's spend reached 95% of the month's budget. Answers go on until AWS Budgets stops them at 100%.                                                                                                                                                                              | [Spend went over a limit](#spend-went-over-a-limit).                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `CallerCapSpentAlarm`                                                 | A caller's spend today went over the daily cap. Answers go on.                                                                                                                                                                                                                         | [Spend went over a limit](#spend-went-over-a-limit).                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `IngestMarkErrorsAlarm`, `IngestErrorsAlarm`, `IngestJobsFailedAlarm` | Changed documents may not reach the index.                                                                                                                                                                                                                                             | [The index is stale](#the-index-is-stale).                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `IngestDispatchErrorsAlarm`                                           | A docs release was announced, but checking it or starting its fetch build failed. Lambda tries twice more within minutes: a later `accepted` line with the same `eventId` means it started. Otherwise the release is not ingested until the site's next one, or a run started by hand. | The dispatch function's log lines with `outcome` `start-failed`, whose `error` says why; [a docs ingest run failed](#a-docs-ingest-run-failed).                                                                                                                                                                                                                                                                                                                              |
| `DocsAnnouncementsRejectedAlarm`                                      | An announcement was refused, and nothing started: malformed, for another stage, or naming a listed site with another repository. Retrying cannot fix it, so it never counts as an error.                                                                                               | The dispatch function's log lines with `outcome` `rejected-invalid`, whose `reason` says why; usually a change on frontend-unimelb's side.                                                                                                                                                                                                                                                                                                                                   |

The failures, newest first, in CloudWatch Logs Insights on the function's log group:

```text
fields @timestamp, outcome, code, error, detail, details.stopReason, write, exchangeId
| filter outcome in ["stream-error", "answer-error", "error", "settle-error", "write-error"]
| sort @timestamp desc
```

On the authorizer's log group, the tokens it refused, by reason. `expired` and `invalid` are readers' own tokens.
`keys-unavailable` and `unexpected` refuse every reader: `detail` says what failed, and for `keys-unavailable` check
that `USER_POOL_ID` names the pool and that the pool's `/.well-known/jwks.json` answers. Many `wrong-client` mean a
calling app whose client ID is missing: `detail` names the token's client ID and the allowed ones, and the app is added
as [tech.md](tech.md#change-these-together) says for a calling app.

```text
fields @timestamp, reason, error, detail
| filter outcome = "token-refused"
| stats count() as refused by reason, bin(15m)
```

On the `IngestRunFunction` log group, the jobs that completed without some pages, or read pages without their
metadata ([sources have no titles](#sources-have-no-titles-or-this-site-only-finds-nothing)); `@message` holds the first
`reasons`:

```text
fields @timestamp, jobId, documentsScanned, documentsFailed, metadataMissing, @message
| filter outcome = "job-complete" and (documentsFailed > 0 or metadataMissing > 0)
| sort @timestamp desc
```

## Spend went over a limit

Answers go on: the limits only warn. Two limits are watched:

- **A caller's daily cap**, $1 (`CALLER_DAILY_USD`). Use varies by reader and by day, so going over it is often fine.
- **95% of the month's budget** (`MONTHLY_WARNING_SHARE` of `MONTHLY_BUDGET_USD`: $47.50 of $50 in prod, $9.50 of $10
  in dev). At 100%, the AWS Budgets backstop stops answers for everyone until the next month. It counts the whole
  account's Bedrock spend, which both stages share once prod exists.

The first answer asked once a caller's spend has reached the cap (`limit` `caller`, once a day for each caller), or
once the month's has reached its warning level (`limit` `month`, once a month), is logged by the chat function as
`over-limit`, with what was spent (`spentUsd`) and the limit (`limitUsd`), and `CallerCapSpentAlarm` or
`MonthlyBudgetNearlySpentAlarm` goes to `ALARM`, and posts to the stage's Slack channel once it has one. Each returns to
OK on its own five minutes later, without a post, ready for the next. On the chat function's log group:

```text
fields @timestamp, limit, caller, spentUsd, limitUsd, exchangeId
| filter outcome = "over-limit"
| sort @timestamp desc
```

- **Who**: `caller` is the reader's `sub`, or a machine client's ID. The audit log's entry for the `exchangeId` has the
  reader's email, and `/audit/usage` gives each caller's questions and cost.
- **A caller over the cap**: usually nothing to do. A caller asking far more than any reader would, such as a script in
  a loop, is worth stopping at its source. To warn later, raise `CALLER_DAILY_USD` in
  `infrastructure/stage/config.ts`.
- **The month nearly spent**: about 5% of the budget is left before answers stop, $2.50 in prod. To keep answering,
  raise `MONTHLY_BUDGET_USD` in `infrastructure/stage/config.ts` and deploy; it sets the AWS Budgets limit too.
- **The AWS Budgets action fired**: the only hard stop. The chat role has `BudgetDenyPolicy` attached, and answers fail
  with `unavailable`, because the month's Bedrock spend passed the budget. Raise the budget, or detach the policy from
  the chat role once the next month starts.

## Correct a caller's spend

When answers failed because of a fault of ours and kept their holds, lower what they count, so that the month's spend,
and the warnings, are right.

Spend lives in the Sonar table (`/orcasonar/<stage>/table-name`) under `pk` `spend`, each item with its `usd`:
`caller#<sub>#<date>` for one caller's day and `month#<month>` for the month's, with dates in Melbourne. Each has
`overAt` once its warning was logged. A reader's `sub` is the `caller` in the chat function's log lines. Lower both by
the same amount in one transaction, so they still agree:

```sh
TABLE=$(aws ssm get-parameter --name /orcasonar/dev/table-name --query Parameter.Value --output text)
USD=0.30   # what to give back
item() { printf '{"Update":{"TableName":"%s","Key":{"pk":{"S":"spend"},"sk":{"S":"%s"}},"UpdateExpression":"ADD #usd :usd","ExpressionAttributeNames":{"#usd":"usd"},"ExpressionAttributeValues":{":usd":{"N":"-%s"}}}}' "$TABLE" "$1" "$USD"; }
aws dynamodb transact-write-items --transact-items \
  "[$(item 'caller#<sub>#2026-10-21'),$(item 'month#2026-10')]"
```

## Move to another Claude model

For example, from Claude Haiku 5.5 to Claude Sonnet 5.5, which is allowed and accepted already, so only step 3's
`ANSWER_MODEL_ID` and step 4 apply. Each model needs its own Marketplace agreement in the account, which the stacks
cannot accept, so do that first: otherwise every answer fails once the change deploys. Both stages share
`umccr-intelligence-prod`, so one agreement serves both.

1. Check the model has an active Australian profile:
   `aws bedrock list-inference-profiles --query "inferenceProfileSummaries[?starts_with(inferenceProfileId, 'au.anthropic')].inferenceProfileId"`.
2. Accept its agreement, following [the manual steps](deploy.md#accepting-the-manual-steps) with its model ID: the
   profile ID without `au.`, for example `anthropic.claude-haiku-5-5`.
3. In `infrastructure/stage/config.ts`, add the profile to `ALLOWED_MODEL_IDS`, and set `ANSWER_MODEL_ID` if it should
   answer. The chat role's permissions follow `ALLOWED_MODEL_IDS`.
4. Add its rates to `app/src/services/pricing.ts`, in US dollars per million tokens at the Australian profile's
   prices, so that the budget counts it. If it is now the dearest allowed model, check that `ANSWER_HOLD_USD`
   (`app/src/services/budget.ts`) still covers its most expensive answer. Check `ANSWER_EFFORT` and
   `MAX_ANSWER_TOKENS` (`app/src/services/answer.ts`) suit it: effort levels and defaults differ between models, and
   thinking counts towards the limit.
5. Before it answers readers, compare it with the current model on the evaluation set in `eval-set/`.
6. Merge: the stateless pipeline deploys it to dev ([later deploys](deploy.md#later-deploys)).

## The index is stale

- Check the ingestion jobs: `aws bedrock-agent list-ingestion-jobs --knowledge-base-id <id> --data-source-id <id>`.
  The IDs are in SSM under `/orcasonar/<stage>/`, as `knowledge-base-id` and `data-source-id`.
- Check the `IngestRunFunction` logs: `started`, `job-running`, `job-complete` with the job's counts (and `reasons`
  when pages failed), `job-failed` with the job's failure reasons, or errors. The index stays marked stale until a job
  completes, so the next run starts another job; a failure that repeats, such as missing permissions, needs fixing at
  its cause.
- To force a job: `aws bedrock-agent start-ingestion-job --knowledge-base-id <id> --data-source-id <id>`. The
  scheduler waits for it, then starts one of its own if the index is still marked stale.
- If the documents themselves are old, check the docs ingest pipeline first: the dispatch function's log for the
  site's last release, and the pipeline's last runs ([a docs ingest run failed](#a-docs-ingest-run-failed)). Or upload
  them again with `make ingest-dev` ([documents](deploy.md#step-5-documents)): it exports each site's committed
  `HEAD` from its local checkout, so pull the checkouts first.

## Sources have no titles, or "This site only" finds nothing

Both mean the index has no metadata. Each passage's `site`, `title`, `url` and `doc_id` come from the page's
`<page>.md.metadata.json`; without them a source's link is empty, and a `site` filter matches no page, so every scoped
question gets "I couldn't find this in UMCCR's documentation".

- Check the last ingestion job: its `numberOfMetadataDocumentsScanned` should equal `numberOfDocumentsScanned`, one
  metadata file per page. 0 means the connector read none. The run function logs the difference as `metadataMissing`
  on `job-complete`; the query in [an alarm fired](#an-alarm-fired) finds the jobs where it is above 0.
- Check a passage. Its `metadata` should hold `site`, `title`, `url` and `doc_id` beside the service's own `_` fields,
  such as `_source_uri`:

  ```sh
  aws bedrock-agent-runtime retrieve --knowledge-base-id <id> --retrieval-query text=onboarding \
    --retrieval-configuration '{"managedSearchConfiguration":{"numberOfResults":1}}' \
    --query 'retrievalResults[0].metadata'
  ```

- The `docs` data source must have no `metadataFilesPrefix`. With one, the connector looks for
  `<prefix><document key>.metadata.json` rather than beside the page. After changing the data source, force a job
  (above): no change under `docs/` marks the index stale, and the job reads the metadata files it now finds.

## Change the guardrail

Follow [guardrail.md](guardrail.md#change-the-guardrail).

## A pipeline run failed

The pipelines, `OrcaSonarStateful` and `OrcaSonarStateless`, post nothing yet ([the pipelines](deploy.md#the-pipelines)),
so a failed run shows only in CodePipeline. The stage that failed, and the run's ID:

```sh
P=OrcaSonarStateless   # or OrcaSonarStateful
aws codepipeline get-pipeline-state --name "$P" --output table \
  --query 'stageStates[].[stageName, latestExecution.status, latestExecution.pipelineExecutionId]'
aws codepipeline list-action-executions --pipeline-name "$P" --max-items 5 --output table \
  --query 'actionExecutionDetails[].[stageName, actionName, status, output.executionResult.externalExecutionSummary]'
```

| Stage            | What failed                                                       | Where to look                                                                                                                                    |
| ---------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Source`         | fetching the branch through the shared GitHub connection          | the action's message; [the GitHub connection](deploy.md#the-github-connection): its status, and the AWS Connector app's access to the repository |
| `Build`          | a test, or `cdk synth`                                            | the CodeBuild log, linked from the failed action in the console; fix it and push                                                                 |
| `UpdatePipeline` | the pipeline updating itself: `cdk deploy` of its toolchain stack | its CodeBuild log; usually the CDK bootstrap, or an IAM change to the pipeline                                                                   |
| `Assets`         | uploading the functions' code                                     | its CodeBuild log                                                                                                                                |
| `Dev`, `Prod`    | the stage stack's deploy, in CloudFormation                       | the stack's failed events, below. After a failed first create, the stack is in `ROLLBACK_COMPLETE`: delete it before the next run                |

```sh
aws cloudformation describe-stack-events --stack-name Dev-OrcaSonarStatelessStack --output table \
  --query "StackEvents[?ends_with(ResourceStatus, 'FAILED')].[Timestamp, LogicalResourceId, ResourceStatusReason]"
```

Then push a fix, which starts a new run, or run the failed actions again, for a cause outside the code:

```sh
aws codepipeline retry-stage-execution --pipeline-name "$P" --stage-name <the stage> \
  --pipeline-execution-id <the run's ID> --retry-mode FAILED_ACTIONS
aws codepipeline start-pipeline-execution --name "$P"   # the branch's latest commit, from the start
```

If a pipeline cannot deploy at all, deploy by hand ([in an emergency](deploy.md#by-hand-in-an-emergency)), and push the
same change.

## A docs ingest run failed

The docs ingest pipeline, `OrcaSonarDocsIngest-<stage>`, posts nothing, like the deploy pipelines, so a failed run
shows only in CodePipeline ([the docs ingest pipeline](deploy.md#the-docs-ingest-pipeline)). The run's variables say
which release it was:

```sh
P=OrcaSonarDocsIngest-dev
aws codepipeline list-pipeline-executions --pipeline-name "$P" --max-items 5 --output table \
  --query 'pipelineExecutionSummaries[].[status, startTime, pipelineExecutionId]'
aws codepipeline get-pipeline-execution --pipeline-name "$P" --pipeline-execution-id <the run's ID> \
  --query 'pipelineExecution.[status, variables]'
```

| Where                       | What failed                                                                                                         | What to do                                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| The dispatch function       | `start-failed`: the fetch build could not be started                                                                | its `error`; a cause outside the code passes with the next release, or start the build by hand ([from each release](deploy.md#from-each-release))   |
| The fetch build             | cloning the commit, the symlink check, or starting the pipeline                                                     | its log in CodeBuild, `orcasonar-docs-fetch-<stage>`; a symlink that leads outside the repository is fixed in the site's repository                 |
| `Export`                    | the toolkit release (not a tag or full commit, or older than `v1.0.0`), the export, or links left after the rewrite | its log; the release is the one frontend-unimelb announced, so a fix to it, or to the site, comes with the site's next release                      |
| `Ingest`, over half deleted | the release deletes more than half of the site's documents                                                          | if the restructure is intended, start the run again with `ALLOW_MASS_DELETE=1`, below                                                               |
| `Ingest`, other             | writing the bucket                                                                                                  | its log; for a cause outside the code, `aws codepipeline retry-stage-execution` with `--retry-mode FAILED_ACTIONS`, which keeps the run's variables |

To let a restructure delete, start the pipeline on the same source with the failed run's variables, from
`get-pipeline-execution` above, and `ALLOW_MASS_DELETE=1`. The `Ingest` log names the source's key:

```sh
aws codepipeline start-pipeline-execution --name "$P" \
  --source-revisions actionName=Source,revisionType=S3_OBJECT_KEY,revisionValue=sources/<slug>/<commit>.zip \
  --variables name=SLUG,value=<slug> name=REPO,value=<repository> name=COMMIT,value=<commit> \
  name=RELEASE,value=<release> name=CONFIG_PATH,value=<config path> name=TOOLKIT_REF,value=<toolkit ref> \
  name=ALLOW_MASS_DELETE,value=1
```

The source is kept 30 days. After that, start the fetch build by hand instead ([from each release](deploy.md#from-each-release)),
and then this.

A run whose release is older than the newest `Ingest` wrote for the site succeeds and writes nothing; its log says
`older than the newest release written`. To write an older commit anyway, start the run with `RELEASE` `0`, which
`Ingest` writes without that check.

If every release of a site logs `ignored-older-release`, or every run writes nothing, the table holds a higher
release than the docs site now announces, as when a site's releases start again from 1. The newest release accepted
for each site is the table's item with `pk` `ingest` and `sk` `release#<slug>`, and the newest written is
`written#<slug>`; delete both, and the site's next release is accepted and written:

```sh
aws dynamodb get-item --table-name OrcaSonarTable-dev --key '{"pk":{"S":"ingest"},"sk":{"S":"release#<slug>"}}'
aws dynamodb get-item --table-name OrcaSonarTable-dev --key '{"pk":{"S":"ingest"},"sk":{"S":"written#<slug>"}}'
aws dynamodb delete-item --table-name OrcaSonarTable-dev --key '{"pk":{"S":"ingest"},"sk":{"S":"release#<slug>"}}'
aws dynamodb delete-item --table-name OrcaSonarTable-dev --key '{"pk":{"S":"ingest"},"sk":{"S":"written#<slug>"}}'
```

## Remove a site's documents

When a site is unregistered or must not be quoted any more, remove it from `INDEXED_SITES` in
`infrastructure/stage/config.ts` and from `site_source` in `scripts/ingest-docs.sh`, and merge, so the docs ingest
pipeline ignores its releases. Then delete its documents and their versions under `docs/<slug>/` in the ingest bucket,
and its `release#<slug>` and `written#<slug>` items in the table. The next ingestion job removes them from the index. Both writers write only
the prefixes of the sites they ingest, so neither puts them back.

## Read the records

Records are under `records/date=YYYY-MM-DD/` and feedback under `feedback/` in the records bucket, whose name is in
`/orcasonar/<stage>/records-bucket-name`. Only the platform team should have read access. Copy examples for the evaluation
set into `eval-set/` without the `callerId` field.

## Read the audit log

Who may read it is in [api.md](api.md#the-audit-log): a member of any group in the stage's `AUDIT_GROUP`, `admin` or
`devs` in dev and `admin` in prod (`infrastructure/stage/config.ts`). The groups in a reader's ID token come from the
pool's pre-token Lambda, which fills them from `umccr/infrastructure-unimelb`'s `auth-master-users-and-groups.hcl`. To
let someone read it, add them to one of those groups there; their next ID token carries it once the change is applied.

To call it, sign in on the stage's docs site, `https://docs.ccgcm.dev/` for dev, open the chat panel once, and copy the
panel's current token in the browser console with `copy(await umccrDocsAuth.getIdToken())`; it lasts an hour. Use it
in Swagger UI at `/schema/swagger-ui/` (**Authorize**, the token alone, without `Bearer`) or with curl:

```sh
curl -H "Authorization: Bearer $TOKEN" 'https://orcasonar.ccgcm.dev/api/v1/audit/usage'
curl -H "Authorization: Bearer $TOKEN" 'https://orcasonar.ccgcm.dev/api/v1/audit/exchanges?outcome=failed'
```

Each read is logged by the audit function as `outcome` `audit-read`, with the reader's `sub` as `viewer`: those lines
say who looked at the audit log.
