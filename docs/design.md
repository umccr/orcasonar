# OrcaSonar design

The decisions behind OrcaSonar and the reasons for them, with its diagrams and costs. Designed on 2026-10-09, with
prices and AWS details checked on 2026-10-08 and 2026-10-09, and revised on 2026-12-15 for the move to UniMelb's
`umccr-intelligence-prod` account. What is deployed is in [architecture.md](architecture.md) and the API in
[api.md](api.md).

Related, in `umccr/docs-platform`: the
[docs.umccr.org platform design](https://github.com/umccr/docs-platform/blob/main/docs/design/docs.umccr.org%20Platform%20Design.md)
and [ADR-0007, chat through OrcaSonar](https://github.com/umccr/docs-platform/blob/main/docs/design/adr/0007-chat-through-orcasonar.md).

## Decisions

| Topic          | Decision, and why                                                                                                                                                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository     | `umccr/orcasonar`, with two pipelines in the same account, one per stack.                                                                                                                                                                                  |
| Account        | UniMelb's `umccr-intelligence-prod`, for both stages, so every name that must be unique in an account carries the stage: the stacks, SSM parameters, the key alias, the API and the metric namespace. No VPC: nothing in the stacks needs one.             |
| Address        | `orcasonar.ccgcm.dev` for dev and `orcasonar.ccgcm.org` for prod, beside the docs sites and the portal. It was `sonar.<stage>.umccr.org` in UMCCR's accounts.                                                                                              |
| API            | A regional API Gateway REST API, because the HTTP APIs OrcaBus services use cannot stream and stop at 30 seconds. Versioned under `/api/v1`, so `/api/v2` can sit beside it, and every error has one shape, API Gateway's own included ([api.md](api.md)). |
| Callers        | Cognito ID tokens from the stage's `ccgcm-auth-<stage>` pool, from named clients only: the docs site's `ccgcm-docs-<stage>` and the portal's `ccgcm-portal-<stage>`. The pool's other clients are refused, and machine callers wait for caps of their own. |
| API docs       | Swagger UI and the contract served on each stage, as the OrcaBus services serve theirs.                                                                                                                                                                    |
| Sources        | UMCCR documentation only. Databases and APIs for real data come later, each as its own data source with its own access rules.                                                                                                                              |
| Knowledge base | A Bedrock managed knowledge base, serverless and pay per use, in its default configuration: managed embeddings, hybrid search and the managed reranker.                                                                                                    |
| Model          | Claude Haiku 5.5 through the Australian cross-Region profile; Sonnet 5.5 is allowed too, as the step up if Haiku's answers are not good enough.                                                                                                            |
| `doc_id`       | `<slug>:<path>`, such as `platform:onboarding`, so citations, `/documents/{id}` and docs links agree.                                                                                                                                                      |

## The name

Sonar sends a signal down and reads back the shape of what lies below; retrieval does the same with a question. The
name follows the house pattern of Orca plus what the thing is, as in orcabus, orcahouse, orcavault and orcaglue.
"Sonar" alone is SonarQube, SonarCloud and Perplexity's Sonar API, so names use `orcasonar` in full. Also considered:
OrcaEcho (Amazon Echo, in an AWS-heavy organisation), OrcaLore (sounds less like search), OrcaFathom (Fathom, the AI
notetaker) and Orcasound, an existing orca hydrophone project.

## At a glance

Callers reach OrcaSonar only through the API. Documents come in through the docs ingest pipeline, for each published
docs release, and `make ingest-dev`, by hand.
[architecture.md](architecture.md#components) describes each part.

```mermaid
flowchart TB
    panel["Docs chat panel on docs.ccgcm.dev,<br/>portal apps: the reader's ID token"]
    later["Later: machine clients,<br/>AI agents, scripts"]

    subgraph stateless["OrcaSonarStatelessStack"]
        waf["AWS WAF<br/>managed rules, rate limit"] --> api["API Gateway REST API<br/>orcasonar.ccgcm.dev"]
        api -- "no token needed" --> mock["Mock integrations<br/>/api/v1/health, /schema/*"]
        api -- "verify the token" --> authz["Lambda authorizer<br/>Cognito ID token"]
        api -- "token routes" --> chat["Chat Lambda<br/>POST /chat, streamed"]
        api -- "token routes" --> query["Query Lambda<br/>/search, /documents, /feedback,<br/>/chat/history"]
        api -- "token routes,<br/>audit groups only" --> audit["Audit Lambda<br/>/audit/*"]
    end

    subgraph stateful["OrcaSonarStatefulStack, under the Sonar KMS key"]
        table[("Sonar table<br/>spend, turns, audit log")]
        records[("Records bucket<br/>30 days")]
        kb[("Managed<br/>knowledge base")]
        ingest[("Ingest bucket<br/>docs/")]
        guardrail["Guardrail"]
    end

    claude["Claude Haiku 5.5 on Bedrock<br/>au. profile: Sydney and Melbourne"]
    publish["Docs ingest pipeline, per release;<br/>make ingest-dev, by hand:<br/>export-kb, then aws s3 sync"]

    panel -- "HTTPS" --> waf
    later -.-> waf
    chat --> table & records
    chat -- "Retrieve" --> kb
    chat -- "ConverseStream" --> claude
    claude --- guardrail
    query -- "Retrieve" --> kb
    query --> ingest & records
    audit --> table
    publish -- "docs/#lt;slug#gt;/" --> ingest
    ingest -- "indexed when changed" --> kb
```

## What a request can reach

The API is internet-facing because readers' browsers call it. What keeps it safe is that a request without a valid
token runs no code of ours: WAF filters first, API Gateway answers the open routes from fixed responses, and
everything else needs the authorizer's approval before a function runs.

```mermaid
flowchart TD
    request["A request to orcasonar.ccgcm.dev"] --> waf{"AWS WAF: bad reputation,<br/>bad input or over the rate limit?"}
    waf -- yes --> blocked["403, blocked"]
    waf -- no --> route{"Which route?"}
    route -- "OPTIONS, CORS preflight<br/>GET /api/v1/health<br/>GET /schema/swagger-ui/<br/>GET /schema/openapi.json" --> mock["API Gateway answers from a mock integration:<br/>a fixed body; no function runs"]
    route -- "POST /api/v1/chat, /search, /feedback<br/>GET /api/v1/chat/history…, /api/v1/documents/{id}, /api/v1/audit/*" --> authz{"Lambda authorizer: a valid<br/>Cognito ID token from an allowed client?"}
    authz -- no --> denied["401; no function runs"]
    authz -- yes --> fn["Chat, query or audit Lambda,<br/>given the caller's sub, client ID, email and groups"]
    route -- "anything else" --> missing["404 not-found, from API Gateway"]
```

`/health` was first served by the query Lambda without a token, and Security Hub flagged it: a function that reads
the knowledge base and both buckets was reachable without authorisation. API Gateway now answers `/health` itself
with `{"status": "ok", "version": "<commit>", "stage"}`, fixed at deploy time, and serves the API docs the same way.
The stack test `reaches a function only through the authorizer` fails if an open method integrates a Lambda.

The open routes give nothing away: they touch no function and no Bedrock, so they cannot run up cost, and the
contract is not secret. The authorizer's answer is cached five minutes per token, and its policy allows every route
of the stage, so a token valid for one route is valid for all.

## One question, end to end

The answer streams as the guardrail releases it, and the citations follow. Search stops after the retrieval.

```mermaid
sequenceDiagram
    autonumber
    participant Panel as Chat panel
    participant Gateway as WAF and API Gateway
    participant Authz as Authorizer
    participant Chat as Chat Lambda
    participant Table as Sonar table
    participant KB as Knowledge base
    participant Claude as Claude and guardrail
    participant Records as Records bucket

    Panel->>Gateway: POST /api/v1/chat, Bearer token, Accept: text/event-stream
    Gateway->>Authz: verify the token (cached 5 minutes)
    Authz-->>Gateway: allow, with sub and client ID
    Gateway->>Chat: invoke, with response streaming
    Chat->>Table: hold the most an answer can cost against the caller's spend today and the month's
    opt the first answer over the caller's daily cap, or over 95% of the month's budget
        Chat->>Chat: log over-limit, which an alarm counts
    end
    Chat-->>Panel: event: meta {exchangeId, conversationId}
    Chat->>Table: the conversation's last 6 turns
    Chat->>KB: Retrieve: the question (a follow-up with the one before), top 8, the sites asked about
    KB-->>Chat: passages with doc_id, url, title, score
    alt no passages
        Chat-->>Panel: the documentation doesn't cover it, with no model call
    else passages
        Chat->>Claude: ConverseStream: passages, question, guardrail, 1,000-token cap
        loop as Claude writes
            Claude-->>Chat: text
            Chat-->>Panel: event: delta {text}
        end
        Chat-->>Panel: event: citations, then event: done {usage, costUsd}
    end
    Chat->>Table: settle the hold at the cost, and save the turn
    Chat->>Records: one JSON record for the exchange
```

## Ingestion

OrcaSonar indexes whatever is under `docs/` in the ingest bucket, and two things put it there. The docs ingest
pipeline ingests each release that frontend-unimelb publishes to the stage's docs site: frontend-unimelb announces the
release on OrcaSonar's event bus, and OrcaSonar fetches the commit and exports it itself, so frontend-unimelb needs no
access to this account, and OrcaSonar decides which sites it indexes. `make ingest-dev` does the same by hand, from
local checkouts. Ingestion jobs on one data source cannot overlap, and an upload changes many objects, so a scheduled
check starts one job at a time rather than one per change. An upload is usually searchable within about 20 minutes.
[architecture.md](architecture.md#ingestion) has the mechanism and the metadata format.

Frontend-unimelb announces after every publish step that ran, including one that published nothing new, and two
announcements can arrive out of order, so the dispatch function keeps each site's newest release with a conditional
write and ignores older ones. Releases accepted minutes apart can still reach the pipeline in the order their fetch
builds finished, so `Ingest`, where runs go one at a time, does the same with the newest release it wrote. A release that fails to start is retried by Lambda and raises an alarm; one that is
malformed is refused, logged and alarmed without a retry, which could not fix it.

```mermaid
flowchart TB
    announce(["frontend-unimelb publishes a release"]) -- "event bus orcasonar-docs-#lt;stage#gt;" --> dispatch["Dispatch Lambda<br/>listed site, newer release?"]
    dispatch -- "StartBuild" --> fetch["Fetch build<br/>clones the commit"]
    fetch -- "zip in the source bucket" --> pipeline["Docs ingest pipeline<br/>Export: export-kb at the announced toolkit release"]
    pipeline --> publish
    build["make ingest-dev, by hand<br/>export-kb from each checkout's HEAD"] --> publish["aws s3 sync, one site<br/>links pointed at the stage's docs site"]
    publish -- "put and delete<br/>docs/#lt;slug#gt;/…md and .metadata.json" --> bucket[("Ingest bucket<br/>versioned, Sonar key")]
    bucket -. "EventBridge: object created<br/>or deleted under docs/" .-> mark["Ingest mark Lambda"]
    mark -- "mark stale, with the change's event ID" --> flag[("Sonar table<br/>stale mark, started job")]
    timer(["Every 15 minutes"]) --> run["Ingest run Lambda"]
    flag --> run
    run --> check{"Stale, and no<br/>job running?"}
    check -- no --> wait["wait for the next run"]
    check -- yes --> job["StartIngestionJob<br/>data source docs"]
    job --> kb[("Managed knowledge base")]
    kb -- "reads docs/" --> bucket
    run -. "once the job completes: clear the mark,<br/>unless a newer change set it" .-> flag
```

## Keeping the data on our side

The data stays inside AWS in Australia, under our own key. One nuance: the managed knowledge base keeps the index in
AWS-managed storage, encrypted with our key, rather than in a resource in our account.
[architecture.md](architecture.md#data-and-privacy) lists where each kind of data lives.

Making it enforceable rather than a default:

1. **No data kept by Bedrock.** Set the account's Bedrock data-retention mode to `none` in ap-southeast-2, with an SCP
   that stops anyone changing it, so models that require retention refuse to run. It is `inherit` in
   `umccr-intelligence-prod`: an organisation administrator's decision.
2. **Only the models we chose.** The chat role may stream only from the `au.` profiles for Haiku 5.5 and Sonnet 5.5,
   and the models behind them in Sydney and Melbourne.
3. **No outside sources.** Only the ingest bucket feeds the knowledge base, and no request calls anything outside AWS.
   The docs ingest pipeline's builds do reach GitHub, for the site's commit and the docs toolkit, and the npm
   registry, for the toolkit's locked dependencies. A site's checkout can be private: it is kept 30 days, under the
   pipeline's own key.
4. **No anonymous access.** Every route that reaches a function needs a token. A WAF allowlist of university and VPN
   ranges is the middle option before a private API, though it blocks readers at home without the VPN.
5. **Private network paths, optional.** VPC endpoints for `bedrock-runtime` and `bedrock-agent-runtime` would cost
   about $35 to $40 a month across two availability zones, nearly doubling the budget, so they wait for a security
   review that asks.
6. **Assessed for Australian government use.** Bedrock is assessed at IRAP PROTECTED, excluding Bedrock Marketplace,
   and AgentCore, which runs managed knowledge bases, joined the 2026 assessment. The report is in AWS Artifact.

If "on our side" must mean storage in our own account, use a self-managed knowledge base with S3 Vectors and an
embedding model run in Sydney. That gives up the managed reranker and hybrid search for placement we can prove.

## Cost, and keeping it under $50 a month

Answers are almost the whole bill. After about $2 a month of fixed costs, $48 is left for questions: about $1.60
a day.

| Item                                              | Price                                                                                                            |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Claude Haiku 5.5, `au.` profile                   | $0.11 per million input tokens, $0.55 per million output tokens, for prompts of up to 100,000 tokens             |
| Claude Sonnet 5.5, `au.` profile                  | $2.20 per million input tokens, $11 per million output tokens                                                    |
| Knowledge base                                    | $0.001 per retrieval; storage $5 per GB-month (well under $1 for the docs)                                       |
| Guardrail                                         | $0.10 to $0.15 per 1,000 text units, per policy; a text unit is up to 1,000 characters                           |
| Lambda, API Gateway, WAF, DynamoDB, records, logs | a few dollars a month together; WAF's web ACL and rules are most of it                                           |
| Docs ingest pipeline                              | CodeBuild and CodePipeline minutes, only for a published release: a few minutes of builds each; not yet measured |

| Use                                             | Tokens assumed                         | Cost each    | Within $48 a month       |
| ----------------------------------------------- | -------------------------------------- | ------------ | ------------------------ |
| Search: ranked passages and links, no model     | none                                   | $0.001       | unlimited in practice    |
| Ask, with Haiku 5.5                             | 5,000 in, 1,000 out, thinking included | about $0.005 | 9,600 a month, 320 a day |
| Ask, with Sonnet 5.5                            | 5,000 in, 1,000 out, thinking included | about $0.026 | 1,850 a month, 61 a day  |
| Plan (later), Sonnet 5.5 with agentic retrieval | 12,000 in, 2,000 out                   | about $0.06  | 790 a month, 26 a day    |

```mermaid
flowchart TD
    question["A question reaches the chat Lambda"] --> limits{"This caller's spend today under $1,<br/>and the month's under 95% of the budget?"}
    limits -- "no, for the first answer over each:<br/>once a day for a caller, once a month" --> warn["Log over-limit; an alarm posts it to the<br/>alerts Slack channel, once the stage has one"]
    limits -- yes --> hold["Hold $0.15, the most an answer can cost,<br/>against the caller's and the month's spend"]
    warn --> hold
    hold --> answer["Answer, within the per-request limits"]
    answer --> price["Price the tokens, retrieval and guardrail;<br/>the cost replaces the hold"]
    backstop["AWS Budgets: Bedrock spend<br/>past the month's budget"] -. "attaches a policy denying<br/>Bedrock to the chat role" .-> answer
```

Dollars, not questions, because answers vary in cost and Bedrock reports each one's tokens. Use is not spread evenly
over days or readers, so the limits warn and never refuse. A caller's cap of $1, about 50 answers, tells the team on
Slack when one reader uses far more than usual, once a day for each; the month's spend reaching 95% of its budget tells
it once a month, while $2.50 is left. The per-request limits keep any answer under about 13 cents, even on Sonnet 5.5,
so the $0.15 hold covers it, and holding first counts answers in flight. The only hard stop is the AWS Budgets backstop, which stops
answers for everyone once the month's budget is spent, possibly hours late, since its data updates a few times a day.
Search, at a tenth of a cent, keeps working then. An answer from Haiku 5.5 costs about a fifth of one from Sonnet 5.5,
and the guardrail's checks are most of it.
[architecture.md](architecture.md#budget) has the mechanism.

## Questions and answers: 30 days, for evaluation

Examples worth keeping longer are copied, without reader IDs, into an evaluation set that tests changes before they
ship. The chat panel tells readers that questions are kept 30 days to improve answers.

```mermaid
flowchart LR
    chat["Chat Lambda"] -- "one JSON record per exchange" --> rec[("records/date=YYYY-MM-DD/<br/>deleted after 30 days")]
    query["Query Lambda"] -- "thumbs up or down" --> fb[("feedback/<br/>deleted after 30 days")]
    rec --> review["Weekly review: thumbs-down answers<br/>and good examples, reader IDs removed"]
    fb --> review
    review --> eval[("eval-set/<br/>kept")]
    eval --> job["Bedrock evaluation job, before a change<br/>to the model, prompt or retrieval ships"]
```

Only the platform team should read the records; today that rests on who has access to the account, not on a bucket
policy.

The audit log keeps the same exchanges, failed ones too, with the reader's email, so portal administrators can review
them through the API without account access. Who may is one setting, `AUDIT_GROUP`, a list of Cognito groups: `admin`
and `devs` in dev, `admin` in prod. The email stays out of the logs and the records, and readers must be told about it
before prod ([open items](project.md#open-items)).

Bedrock's model invocation logging is a setting for the whole account and Region, and would capture every Bedrock
call with full prompts. OrcaSonar writes its own records instead: leave invocation logging off unless OrcaSonar is the
account's only Bedrock user.

## Deploying

Each stack deploys on its own, so the data and the API deploy apart: a pipeline per stack, in the same account. Prod's
stage comes with prod, and Slack alerts once the account has its channel:

```mermaid
flowchart LR
    push["Push to main"] --> test["Tests: infrastructure,<br/>app and cdk-nag"]
    test --> synth["Synth"]
    synth --> dev["Dev<br/>umccr-intelligence-prod"]
    dev --> approve{"PromoteToProd<br/>approval"}
    approve --> prod["Prod<br/>umccr-intelligence-prod"]
    test & synth & dev & prod -. "failures" .-> slack["Slack alerts"]
```

| Stack                     | Holds                                                                                                       | Why it is separate                                   |
| ------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `OrcaSonarStatefulStack`  | the Sonar KMS key, ingest and records buckets, Sonar table, knowledge base and its data source, guardrail   | data and the index survive API changes; kept in prod |
| `OrcaSonarStatelessStack` | the API and its domain, WAF, the functions, the API docs, ingestion scheduling, alarms, the budget backstop | changes often and is safe to replace                 |

Each stage's stacks carry its name, such as `Dev-OrcaSonarStatefulStack`, since both stages share the account.
[deploy.md](deploy.md) has the steps.

## Sources

- API: [API Gateway response streaming for REST APIs](https://aws.amazon.com/about-aws/whats-new/2025/11/api-gateway-response-streaming-rest-apis);
  [limits and caveats](https://aws.amazon.com/blogs/compute/building-responsive-apis-with-amazon-api-gateway-response-streaming/);
  [mapping template quotas](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-execution-service-limits-table.html);
  `orca-ui-v2/src/api/auth-middleware.ts`
- Knowledge base: [managed knowledge base](https://aws.amazon.com/about-aws/whats-new/2026/06/amazon-bedrock-managed-knowledge-base/);
  [creating one: KMS key and embedding options](https://docs.aws.amazon.com/bedrock/latest/userguide/kb-managed-create.html);
  [S3 connector](https://docs.aws.amazon.com/bedrock/latest/userguide/kb-managed-ds-s3.html);
  [metadata files](https://docs.aws.amazon.com/bedrock/latest/userguide/kb-metadata.html);
  [pricing](https://aws.amazon.com/blogs/machine-learning/build-enterprise-search-for-agents-with-amazon-bedrock-managed-knowledge-base/)
- Data protection: [Bedrock data protection](https://docs.aws.amazon.com/bedrock/latest/userguide/data-protection.html);
  [abuse detection](https://docs.aws.amazon.com/bedrock/latest/userguide/abuse-detection.html);
  [data retention modes](https://docs.aws.amazon.com/bedrock/latest/userguide/data-retention.html);
  [VPC endpoints](https://docs.aws.amazon.com/bedrock/latest/userguide/vpc-interface-endpoints.html);
  [IRAP services in scope](https://aws.amazon.com/compliance/services-in-scope/IRAP/)
- Models and prices: [Claude Haiku 5.5 model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-haiku-5-5.html);
  [Claude Sonnet 5.5 model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-5-5.html);
  [adaptive thinking and effort](https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-adaptive-thinking.html);
  [regional pricing and Haiku 4.5](https://www.cloudzero.com/blog/amazon-bedrock-pricing/);
  [Guardrails pricing](https://cloudchipr.com/blog/amazon-bedrock-pricing)
- Agents, later: [AgentCore Gateway: OpenAPI to MCP](https://aws.amazon.com/blogs/machine-learning/introducing-amazon-bedrock-agentcore-gateway-transforming-enterprise-ai-agent-tool-development/).
  Name: [Orcasound](https://www.orcasound.net/)
