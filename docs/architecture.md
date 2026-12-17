# Architecture

What runs in each stage, component by component, and how a question, ingestion, the budget and the records work.

## Components

| Component              | Stack     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AWS WAF                | stateless | AWS managed rule groups (IP reputation, common rules, known bad inputs) and a rate limit of 300 requests per five minutes per address. Four common rules that inspect the body only count ([why](tech.md#deliberate-though-it-can-look-wrong)).                                                                                                                                                                                                                            |
| API Gateway REST API   | stateless | Regional, at the stage's hostname, such as `orcasonar.ccgcm.dev`, on a certificate in the same region, with the default `execute-api` endpoint disabled and a limit of 20 requests per second. Its alias record is written into the zone in `umccr-dns-prod` through the zone's delegation role. Answers `/api/v1/health` and the API docs itself, from mock integrations.                                                                                                 |
| Lambda authorizer      | stateless | A TOKEN authorizer: verifies a Cognito ID token from the `ccgcm-auth-<stage>` pool in `umccr-auth-prod`, issued to an allowed client, with `aws-jwt-verify` and the pool's public signing keys. Passes on the caller's `sub`, client ID, email and groups; cached five minutes per token.                                                                                                                                                                                  |
| Chat Lambda            | stateless | `POST /chat`, with response streaming: holds the budget, retrieves, calls Claude with the guardrail, streams the answer, settles the hold and records the exchange ([a question](#a-question)). Reads the guardrail's version from SSM every five minutes.                                                                                                                                                                                                                 |
| Query Lambda           | stateless | `/search`, `/documents/{id}`, `/feedback`, and the reader's own history (`/chat/history…`), which it reads through the audit log's index by caller.                                                                                                                                                                                                                                                                                                                        |
| Audit Lambda           | stateless | `/audit/*`, for members of the audit groups only: `admin` and `devs` in dev, `admin` in prod, which the pool's pre-token Lambda adds to the token. Reads only the table, and logs every read with who made it.                                                                                                                                                                                                                                                             |
| Ingestion Lambdas      | stateless | One marks the index stale when an object under `docs/` changes; the other runs every 15 minutes and starts a job when one is needed ([ingestion](#ingestion)).                                                                                                                                                                                                                                                                                                             |
| Docs ingest pipeline   | stateless | The event bus `orcasonar-docs-<stage>`, which accepts only frontend-unimelb's announcements of a published docs release; a dispatch Lambda that keeps each indexed site's newest release and starts a fetch build, which clones the release's commit; and the pipeline `OrcaSonarDocsIngest-<stage>`, which exports it and writes it under `docs/<slug>/` ([ingestion](#ingestion)). Its source and artifact buckets keep release files 30 days, under a key of their own. |
| Alarms and alerts      | stateless | Alarms on failed answers and writes, spend over a limit, 5XX responses, crashes and timeouts, and ingestion. Only spend over a limit notifies anyone: on the stage's alerts Slack channel, as it fires, once the stage names one. Until then no alarm notifies anyone.                                                                                                                                                                                                     |
| Budget backstop        | stateless | An AWS Budgets monthly budget on Bedrock that notifies at 80% and, at 100%, attaches a policy denying Bedrock to the chat role.                                                                                                                                                                                                                                                                                                                                            |
| Sonar KMS key          | stateful  | Encrypts the buckets, the table, the guardrail and the knowledge base's index. Rotated yearly.                                                                                                                                                                                                                                                                                                                                                                             |
| Ingest bucket          | stateful  | The knowledge base's only input. The docs ingest pipeline's `Ingest` role writes under `docs/` only, and `make ingest-dev`, as an administrator of the account; both through IAM, since the bucket policy grants no one. Versioned, with replaced versions kept 30 days.                                                                                                                                                                                                   |
| Managed knowledge base | stateful  | AWS-managed vector store, embeddings, hybrid search and reranker. One data source, `docs`, on the ingest bucket's `docs/` prefix.                                                                                                                                                                                                                                                                                                                                          |
| Guardrail              | stateful  | Denied topics, AWS keys and passwords, masking of emails and phone numbers in answers, and a grounding check ([guardrail.md](guardrail.md)).                                                                                                                                                                                                                                                                                                                               |
| Records bucket         | stateful  | One JSON record per exchange under `records/`, and feedback under `feedback/`, deleted after 30 days. `eval-set/` is kept.                                                                                                                                                                                                                                                                                                                                                 |
| DynamoDB table         | stateful  | Spend counters, conversation turns, the audit log (with an index by time and one by caller) and the ingestion state, with point-in-time recovery.                                                                                                                                                                                                                                                                                                                          |

The stateful stack keeps everything that holds data, so API changes never touch it. The stateless stack finds the
stateful resources through SSM parameters under `/orcasonar/<stage>/`, and, under the same prefix, what comes from
other accounts: its hostname, certificate, DNS zone and delegation role, and the Cognito pool and clients, which
`umccr/infrastructure-unimelb` writes. The functions run outside a VPC: they call AWS APIs and the pool's signing keys,
nothing else.

## A question

1. The chat panel posts the question to `/api/v1/chat` with the reader's ID token; WAF and the authorizer let it
   through.
2. The chat Lambda holds $0.10 against the reader's spend today and the month's. Over the reader's daily cap, or 95%
   of the month's budget, it answers all the same; the first answer over each logs `over-limit`, which an alarm counts
   and posts to the stage's alerts Slack channel, once it has one.
3. It sends `meta` (`exchangeId`, `conversationId`), loads the conversation's last six turns, and retrieves the top
   eight passages, filtered on `site` when the question is limited to sites. A follow-up such as "and in prod?" names
   little to search for, so it is searched for with the question before it.
4. With no passages, it says the documentation does not cover the question, without calling the model.
5. Otherwise it calls Claude through `ConverseStream` with the [guardrail](guardrail.md), the passages as the grounding
   source and the question as the query, and streams each piece of the answer as a `delta` event.
6. It prices the exchange from the tokens used, settles the hold at that cost, and sends `citations`, the passages the
   answer cites. It saves the turn, the record and the audit entry, then sends `done` with the usage and cost. A write
   that fails is logged as `write-error` and raises an alarm, but cannot fail an answer the reader already has.
7. If answering fails, the hold settles at what is known to be spent: nothing before retrieval, the retrieval until
   Bedrock accepts the model call, and the whole hold once it has, since a failed stream can still bill tokens. A call
   Bedrock refuses, as for missing model access or throttling, bills nothing.

## Ingestion

Each release that frontend-unimelb publishes to the stage's docs site is announced on OrcaSonar's event bus. The
dispatch function checks the announcement, ignores sites outside `INDEXED_SITES` and releases older than the newest it
accepted for the site, and starts a fetch build, which clones the commit through the shared GitHub connection and
starts the docs ingest pipeline on a zip of it. The pipeline's `Export` exports the site's pages with the announced
release of the docs toolkit's `export-kb` and points their links at the stage's docs site, and its `Ingest` syncs them
under `docs/<slug>/`, deleting removed pages, unless that would delete more than half of them. Runs go one at a time,
in the order their fetch builds finished, so `Ingest` first records the release as the newest it wrote for the site,
and writes nothing for an older one. `make ingest-dev` does
the same from local checkouts, by hand ([deploy.md](deploy.md#step-5-documents)). Every change marks the index stale, with the
change's event ID as its revision. Every 15 minutes, if the index is stale and no job is running, one ingestion job
starts, and the revision it covers is kept with it. The mark is cleared only when that job completes and no newer
change has marked the index since; otherwise the next run starts another job. A job that fails or is stopped leaves
the mark, so the next run tries again, and raises `IngestJobsFailedAlarm`. A job that completes clears the mark even
if some pages failed or were read without their metadata, since the same pages would fail again; its `job-complete`
log line counts both.

Each page's metadata file sits beside it, as `<page>.md.metadata.json`, which is where the S3 connector looks when
the data source names no metadata prefix. The docs toolkit's `export-kb` writes this one for
`docs/platform/onboarding.md`, in the typed format Bedrock reads, and `make ingest-dev` points its `url` at
docs.ccgcm.dev:

```json
{
  "metadataAttributes": {
    "doc_id": { "value": { "type": "STRING", "stringValue": "platform:onboarding" } },
    "site": { "value": { "type": "STRING", "stringValue": "platform" } },
    "title": { "value": { "type": "STRING", "stringValue": "Onboarding a site" } },
    "url": {
      "value": { "type": "STRING", "stringValue": "https://docs.ccgcm.dev/platform/onboarding/" }
    },
    "commit": { "value": { "type": "STRING", "stringValue": "3f2c9e1" } },
    "updated": { "value": { "type": "STRING", "stringValue": "2026-10-09" } }
  }
}
```

Each passage keeps its page's `doc_id`, `site`, `title` and `url`, so sources become links and retrieval can filter on
`site` when a question names sites.

## Budget

The chat Lambda prices each answer from the tokens Bedrock reports, at the model's rates, plus the retrieval and the
guardrail's checks.

- **Caller cap per day**: $1. Use varies by reader and by day, so going over it only warns.
- **Month**: a warning at 95% of the month's budget, and the AWS Budgets backstop at 100%.
- **Per-request limits** ([api.md](api.md#limits)) keep any answer under about 8 cents.
- **The limits warn**: an answer asked over the cap or the month's warning level goes ahead. The first over each, once
  a day for a caller and once a month for the month, is logged as `over-limit`, through a conditional mark on the
  caller's or the month's counter, and an alarm on that line posts to the stage's alerts Slack channel, once it has
  one.
- **Holds**: before an answer, $0.10 is added to the caller's and the month's spend in one DynamoDB transaction, so
  answers in flight count towards the limits; the answer's cost then replaces it.
- **Backstop**: the AWS Budgets action, the only hard stop: once the month's Bedrock spend passes the budget, answers
  stop for everyone until the next month. Budgets data updates only a few times a day, so it can stop them hours late.

Both limits renew at midnight in Melbourne; the month's budget is in `infrastructure/stage/config.ts`.

## Records and evaluation

Each exchange is written to `records/date=YYYY-MM-DD/<exchangeId>.json`: the question, the answer, the cited sources
and their scores, the model, tokens, cost, response time, whether the guardrail blocked or masked the answer, and the caller's `sub`.
Feedback goes under `feedback/`. Both are deleted after 30 days; `eval-set/` keeps chosen examples without caller IDs
([runbook](runbook.md#read-the-records)). The table keeps the same exchanges, failed ones too, as the audit log, with
the reader's email ([audit API](api.md#the-audit-log)).

## Data and privacy

| Data                            | Where it lives                          | Control                                                                                                                                                                                                               |
| ------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source documents                | the ingest bucket, Sydney               | public access blocked; Sonar KMS key; written only by the docs ingest pipeline, under `docs/`, and by the account's administrators with `make ingest-dev`                                                             |
| Docs releases being ingested    | the source and artifact buckets, Sydney | a site repository's checkout, cloned from GitHub, private for some sites, and its exported documents; public access blocked; the docs ingest pipeline's own KMS key, which only its builds use; deleted after 30 days |
| The index: chunks and vectors   | Bedrock's managed vector store, Sydney  | encrypted with the Sonar KMS key, chosen when the knowledge base is created; AWS-managed storage, not a resource in this account                                                                                      |
| Embedding and reranking         | service-managed models                  | AWS does not say where they run: confirm before indexing anything sensitive. Bringing Titan Text Embeddings V2 instead switches off the managed reranker                                                              |
| Questions and answers in flight | Claude, through the `au.` profile       | Sydney and Melbourne only. Bedrock keeps no prompts or answers and does not train on them; model providers cannot reach the accounts where models run                                                                 |
| Records, turns, spend           | the records bucket and the table        | Sonar KMS key; deleted after 30 days                                                                                                                                                                                  |
| The audit log, with emails      | the table                               | Sonar KMS key; deleted after 30 days; read through the API by the audit group only                                                                                                                                    |
| Logs                            | CloudWatch                              | the caller's `sub`, the outcome and the cost; never the question, the answer or the email                                                                                                                             |

[design.md](design.md#keeping-the-data-on-our-side) says how each control is enforced.

## Open items

The details behind [project.md](project.md#open-items)'s list, where it needs them.

- **Model access in `umccr-intelligence-prod`.** Claude Haiku 5.5's and Sonnet 5.5's agreements were accepted there on
  2026-12-16, and both models are `AVAILABLE` in Sydney and Melbourne. Sonnet 5's and Haiku 4.5's, which the first
  deploy named, never were.
- **How Converse reports a decline.** Claude's `refusal` stop reason has no equivalent among Converse's, and AWS does
  not say which one it becomes. The chat takes `content_filtered`, and `refusal` should it ever appear, as the model
  declining: the reader gets `unavailable` of type `model-declined`, with Bedrock's `stopReason` in its `details`, and
  the log a `stream-error` or `answer-error` line with the same. Check the first such answer's log, and what the model returned, against this.
- **A budget per stage.** Each stage's backstop filters on Bedrock across the account, so once prod is deployed each
  would count both stages' spend. Give each stage a filter of its own, or one budget for the account, before prod.
- **The budget backstop** filters on the service `Amazon Bedrock`, but Anthropic's models are billed through AWS
  Marketplace under their own names. Check where the first answers' cost appears in Cost Explorer, and filter on that;
  AWS Budgets can filter on Bedrock's model and provider since October 2026.
- **A canary** on `/health` would show that the domain, WAF and API Gateway are up, but runs no function; a deeper
  one waits for a machine client that can call `/chat`.
- **Keeping failed docs announcements.** Nothing keeps an announcement that fails on its way. frontend-unimelb's
  forwarding rule retries throttled or failed deliveries to the bus for 24 hours, then drops them, and drops at once
  one the bus cannot take: a missing bus, or a policy or role that refuses it. The bus's rule does the same with the
  dispatch function, and Lambda retries a check or start of the fetch build that fails twice, then discards the event.
  Only `IngestDispatchErrorsAlarm`, and the rules' `FailedInvocations` metrics, show it. With three sites that is accepted:
  each catches up at its next release, or with a run started by hand. Before more repositories and sites are indexed,
  give each hop an SQS dead-letter queue, with an alarm on its depth and a way to redrive it: the forwarding rule's
  target in frontend-unimelb (`lib/docs/pipelines/announcements.ts`), and the bus rule's target and an on-failure
  destination for the dispatch function here (`infrastructure/stage/docs-ingest.ts`).
- **Narrower trust in announcements.** The bus accepts `ccgcm.docs` announcements from any principal in
  frontend-unimelb's account, and anything there that can put such an event on its default bus is forwarded. An
  announcement can name any commit of a listed repository, and a release number far ahead of the site's would make
  the dispatch function ignore the site's real releases, logged as `ignored-older-release` and alarmed by nothing.
  Before more repositories are indexed: limit the bus policy to frontend-unimelb's `docs-announce` role
  (`aws:PrincipalArn`, or `events:eventBusInvocation`, tried in dev first, since EventBridge does not document which
  it sets for a forwarded event), check in the fetch build that the commit is on the repository's default branch,
  accept the same release again only with the same commit, and alarm when every release of a site is ignored.
- **Each build's own artifacts.** CodePipeline lets `Export`, which reads repository content, read and write every
  object in the artifact bucket, so a run's `Export` could replace the `Documents` of a run queued behind it, which
  that run's `Ingest` then writes under its own `docs/<slug>/`. It takes code execution in the toolkit's export to
  reach. Narrow each build's role to its own input and output prefixes, with a dev run to confirm them.
