# Project

What OrcaSonar is for, who uses it, what release 1 covers, where it stands and what is still open. Start here;
[tech.md](tech.md) covers the code and its conventions, and [design.md](design.md) the decisions behind it.

## What OrcaSonar is

OrcaBus runs the pipelines and workflows, OrcaHouse holds the data, and OrcaSonar finds the knowledge and
documentation behind them.

Release 1 answers questions about UMCCR's documentation in the chat panel on [docs.ccgcm.dev](https://docs.ccgcm.dev)
and in the portal's apps on portal.ccgcm.dev. A signed-in reader asks, and Claude writes a short answer from the
matching passages, with numbered citations that link to their pages. Search returns the passages without a model. Both
go through one API, `https://orcasonar.ccgcm.dev/api/v1` in dev ([api.md](api.md)).

OrcaSonar answers only from what it has indexed: when retrieval finds nothing, it says so and calls no model. A
[guardrail](guardrail.md) refuses medical advice about a person and requests for personal data about patients, and its grounding
check flags answers the passages do not support.

## Who uses it

| Who                       | How                                                                                                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Readers of docs.ccgcm.dev | Signed in through the `ccgcm-auth-<stage>` Cognito pool; the chat panel sends their ID token from the `ccgcm-docs-<stage>` client. Each has a daily cap and their own history.                    |
| Portal users              | The same pool, through the `ccgcm-portal-<stage>` client, on portal.ccgcm.dev.                                                                                                                    |
| An account administrator  | Runs `make ingest-dev` for a first upload, which exports each site's pages, with a metadata file each, into the ingest bucket. The docs ingest pipeline does the same for each published release. |
| The platform team         | Deploys OrcaSonar, answers its alarms, holds its budget, reads the audit log and reviews the records weekly for the evaluation set.                                                               |

## Release 1, and what comes later

|           | Release 1                                                                                                                  | Later, when someone needs it                                                      |
| --------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Callers   | the docs chat panel and the portal's apps; in dev, also portal apps run on a developer's machine                           | a machine client, AgentCore Gateway offering the API to agents as MCP tools       |
| Sources   | the docs sites' pages, exported for each published release, in one data source, `docs`                                     | OrcaBus API docs, OrcaHouse schemas, OrcaBus APIs, each with its own access rules |
| Modes     | Ask, answered by Claude; Search, passages without a model                                                                  | Plan: Claude with agentic retrieval, at about three times the cost of Ask         |
| Endpoints | `/chat`, `/chat/history`, `/search`, `/documents/{id}`, `/feedback`, `/audit/*`; `/health` and the API docs, open          | `/sources`, what is indexed; `/usage`, the caller's spend today against the cap   |
| Watching  | alarms in CloudWatch, spend over a limit on the stage's alerts Slack channel once it has one, and the AWS Budgets backstop | a Synthetics canary                                                               |

## Where it fits

| Repository                        | What OrcaSonar takes from it, or gives it                                                                                                                                                                                                                   |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `umccr/infrastructure-unimelb`    | The account; `umccr-intelligence/orcasonar-<stage>`, which writes the hostname, certificate, DNS zone and its delegation role, and the Cognito pool and clients under `/orcasonar/<stage>/`; the Cognito pools, and the groups their pre-token Lambda adds. |
| `umccr/frontend-unimelb`          | docs.ccgcm.dev and portal.ccgcm.dev: the API URL the chat panel calls (`SONAR_API_URLS`), and its docs site pipelines, which publish the docs sites and announce each release for OrcaSonar to index, and `make publish-dev`, by hand.                      |
| `umccr/docs-toolkit`              | The chat panel (`src/components/Chat.astro`, `src/scripts/chat/`) and `export-kb`, which writes the documents and their metadata.                                                                                                                           |
| `umccr/docs-platform`             | Its [ADR-0007](https://github.com/umccr/docs-platform/blob/main/docs/design/adr/0007-chat-through-orcasonar.md) chose to answer through OrcaSonar. Its publish steps feed only the earlier deployment, until docs.umccr.org is retired.                     |
| `OrcaBus/platform-cdk-constructs` | The pipeline construct is adapted from its `DeploymentStackPipeline`.                                                                                                                                                                                       |

The interfaces with the docs sites are in the [README](../README.md#contract-with-the-docs-sites), and what must change
in more than one repository at once is in [tech.md](tech.md#change-these-together).

## Principles

Every change keeps to these; [design.md](design.md) has the reasons.

1. **The data stays in Australia, under our own key.** Everything runs in ap-southeast-2 and is encrypted with the
   Sonar KMS key, the index included. Claude is called only through the `au.` inference profiles, which run in Sydney
   and Melbourne. The knowledge base reads only the ingest bucket, and nothing outside AWS is called.
2. **No code of ours runs without a valid token.** WAF filters first, API Gateway answers the open routes itself, and
   every route that reaches a function needs the authorizer. A stack test fails if an open route reaches a Lambda.
3. **Answers come from the documentation, with their sources.** No passages means no model call.
4. **The budget counts dollars, not questions.** $50 a month in prod and $10 in dev, with a cap of $1 a day per
   caller and per-request limits that keep any answer under about 8 cents. Going over the cap, or past 95% of the
   month's budget, raises an alarm, which warns the team on Slack once the stage has its alerts channel, and never
   refuses an answer; AWS Budgets is the only hard stop, and Search keeps working when it stops answers.
5. **Questions are kept 30 days, and never logged.** Logs hold the caller's `sub` and the outcome, never the question,
   the answer or the email. The audit log keeps the email for the audit group only.
6. **The data outlives the API.** The stateful stack holds the key, buckets, table, knowledge base and guardrail; the
   stateless stack holds everything else and can be replaced without touching them.
7. **People make the decisions that bind UniMelb.** Model licence terms, Bedrock's data-retention mode and who hears the
   alerts are decided by an administrator or the team, never by a deploy; the chat role has no AWS Marketplace
   permissions.

## Stages

| Stage | API                                                    | Hosts that call it                   | Month's budget |
| ----- | ------------------------------------------------------ | ------------------------------------ | -------------- |
| dev   | `https://orcasonar.ccgcm.dev/api/v1`                   | `docs.ccgcm.dev`, `portal.ccgcm.dev` | $10            |
| prod  | `https://orcasonar.ccgcm.org/api/v1`, not deployed yet | `docs.ccgcm.org`, `portal.ccgcm.org` | $50            |

Both stages run in UniMelb's `umccr-intelligence-prod` account, so every name there that must be unique carries the
stage. Two pipelines in the same account, one per stack, deploy them ([deploy.md](deploy.md)): to dev, and, once
prod is deployed, to prod after approval. Prod waits for the `ccgcm-auth-prod` pool and a DNS zone for
`orcasonar.ccgcm.org`.

## Where it stands

| Date       | Milestone                                                                                                                                                              |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-10-09 | Designed ([design.md](design.md)).                                                                                                                                     |
| 2026-10-13 | The pipelines deployed; in dev, the knowledge base and guardrail created and the first documents indexed.                                                              |
| 2026-10-15 | The chat panel answers in dev, once the region policy allowed ap-southeast-4, the Claude agreements were accepted and the chat function stopped sending `temperature`. |
| 2026-10-21 | stg dropped; a pre-production review fixed holds, made writes after an answer best-effort, added alarms and set four WAF body rules to count.                          |
| 2026-10-27 | The first release merged to `main` (pull request #2).                                                                                                                  |
| 2026-10-29 | The audit log API (#3); OrcaUI as a caller, with UMCCR's platform names copied into this repository (#4).                                                              |
| 2026-10-30 | `docs/` published at docs.umccr.org/orcasonar/ (#5).                                                                                                                   |
| 2026-11-12 | Readers' chat history, audit conversations, and the `localhost` client in beta (#6).                                                                                   |
| 2026-11-19 | Prod deployed in UMCCR's prod account, at `sonar.prod.umccr.org`, for pilot users on docs.umccr.org.                                                                   |

In `umccr-intelligence-prod`, dev was deployed through its pipelines on 2026-12-16 ([deploy.md](deploy.md)), and
Claude Haiku 5.5's and Sonnet 5.5's agreements were accepted the same day. Prod is next. The earlier deployment in UMCCR's accounts keeps serving docs.umccr.org from
`sonar.prod.umccr.org` until prod is live here, and is then retired; its beta and its pipelines go once the move
merges.

## Open items

[architecture.md](architecture.md#open-items) has the details.

| Open item                                                                                                                                                                                                                                              | Where it is decided                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Haiku 5.5 answers, at effort `medium`: compare it with Sonnet 5.5, and with effort `low`, on real questions, genomics and schema questions included, before readers rely on it.                                                                        | `ANSWER_MODEL_ID` in `config.ts`, `ANSWER_EFFORT` in `answer.ts` |
| How Bedrock's Converse API reports Claude declining a question, which AWS does not document; `content_filtered` is taken as one.                                                                                                                       | `BedrockAnswerer` in `app/src/aws/bedrock.ts`                    |
| A team address or the Slack channel hears the AWS Budgets backstop's notices; nobody subscribes to the budget topic yet.                                                                                                                               | `ALERT_EMAILS`, or AWS Chatbot ([deploy.md](deploy.md#alerts))   |
| An organisation administrator sets Bedrock's data-retention mode to `none`, with an SCP; it is `inherit` (2026-12-14).                                                                                                                                 | [deploy.md](deploy.md#data-retention)                            |
| Whether the budget backstop sees Claude's cost, which AWS Marketplace bills under the model's name.                                                                                                                                                    | the `Budget` in `stateless-stack.ts`                             |
| `MIN_SCORE`, below which passages are left out, is tuned on real questions; unset, every passage counts.                                                                                                                                               | the chat function's environment                                  |
| Whether the guardrail keeps masking email addresses and phone numbers in answers, the contacts the docs publish included.                                                                                                                              | [guardrail.md](guardrail.md#open-items)                          |
| The grounding check is confirmed to stop an answer the passages do not support.                                                                                                                                                                        | [guardrail.md](guardrail.md#open-items)                          |
| The chat panel's notice says administrators can review questions with the reader's email, before the audit log reaches prod readers.                                                                                                                   | `umccr/docs-toolkit`                                             |
| Failed pipeline runs post to Slack, once the account has an AWS Chatbot channel for build alerts; until then, someone checks each run.                                                                                                                 | `infrastructure-unimelb`, then `PIPELINE_NOTIFICATIONS`          |
| Announcements that fail are kept for a retry, before more repositories and sites are indexed: today one that EventBridge cannot deliver, or whose fetch build fails to start after Lambda's retries, is lost, apart from the alarms.                   | [architecture.md](architecture.md#open-items)                    |
| Announcements are trusted less, before more repositories are indexed: the bus takes them from frontend-unimelb's `docs-announce` role only, the fetch build checks the commit is on the default branch, and a release far ahead of a site's is caught. | [architecture.md](architecture.md#open-items)                    |
| Each docs ingest build reads and writes only its own artifacts: today `Export` can write every object in the artifact bucket.                                                                                                                          | [architecture.md](architecture.md#open-items)                    |
| Each stage gets a budget of its own before prod: both stages' AWS Budgets backstops count the whole account's Bedrock spend.                                                                                                                           | the `Budget` in `stateless-stack.ts`                             |
| Caps and history follow the Cognito `sub`, which differs per identity provider: revisit when the clients offer Google as well as AAF.                                                                                                                  | the `ccgcm-auth-<stage>` pools in `infrastructure-unimelb`       |
| AWS says where the managed knowledge base's embedding and reranking models run, before anything sensitive is indexed.                                                                                                                                  | [design.md](design.md#keeping-the-data-on-our-side)              |
| A WAF allowlist of university and VPN ranges, or VPC endpoints for Bedrock, only if a security review asks.                                                                                                                                            | [design.md](design.md#keeping-the-data-on-our-side)              |

## Vocabulary

| Term                | Meaning                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------ |
| reader              | a person asking through the chat panel                                                                             |
| caller              | whoever a token belongs to: a reader's Cognito `sub`, later a machine client's ID; caps are per caller             |
| site, slug          | one docs site, such as `platform`; its documents are under `docs/<slug>/` in the ingest bucket                     |
| `doc_id`            | a page's ID, `<slug>:<path>`, such as `platform:onboarding`, the same in metadata, citations and `/documents/{id}` |
| passage             | a piece of a page that retrieval returns, with its page's `doc_id`, `title`, `url` and `site`                      |
| citation            | a passage the answer cites: `[n]` in the answer is the citation whose `ref` is n                                   |
| exchange            | one question and its answer, `x_` and 32 hex characters                                                            |
| conversation, turn  | exchanges that follow one another, `c_` and 32 hex characters; the last six turns go to the model                  |
| Ask, Search, Plan   | Ask answers with Claude; Search returns passages without a model; Plan is a later mode                             |
| hold, settle        | the $0.10 held against the budget before an answer, and replacing it with what the answer cost                     |
| cap                 | what one caller is expected to spend in a day, $1; going over it warns the team, and refuses nothing               |
| stale mark          | the note in the table that documents changed since the index was last brought up to date                           |
| dev, prod           | the stages, both in `umccr-intelligence-prod`; beta was the dev stage in UMCCR's dev account                       |
| stateful, stateless | the two stacks in each stage: the data, and everything else                                                        |
| alerts channel      | `AwsChatBotTopic-alert-<stage>`, the stage's SNS topic that AWS Chatbot posts to Slack; not created yet            |
