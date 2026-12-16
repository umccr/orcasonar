---
inclusion: fileMatch
fileMatchPattern: 'app/**'
---

# Working in `app/`

The app is ES modules, bundled by esbuild into six Lambdas, and tested with Vitest. Run its checks with
`cd app && pnpm check && pnpm test`, or `make check-all && make test-all` from the root.

## Functions

| Function             | Entry point               | Invoked by                                                  | Memory, timeout |
| -------------------- | ------------------------- | ----------------------------------------------------------- | --------------- |
| `ChatFunction`       | `handlers/chat.ts`        | `POST /api/v1/chat`, with response streaming                | 1,024 MB, 5 min |
| `QueryFunction`      | `handlers/query.ts`       | `/search`, `/documents/{id}`, `/feedback`, `/chat/history…` | 512 MB, 29 s    |
| `AuditFunction`      | `handlers/audit.ts`       | `/audit/*`, for the audit group only                        | 512 MB, 29 s    |
| `AuthorizerFunction` | `handlers/authorizer.ts`  | API Gateway TOKEN authorizer, cached five minutes per token | 256 MB, 10 s    |
| `IngestMarkFunction` | `handlers/ingest-mark.ts` | EventBridge: an object created or deleted under `docs/`     | 256 MB, 10 s    |
| `IngestRunFunction`  | `handlers/ingest-run.ts`  | EventBridge: every 15 minutes                               | 256 MB, 30 s    |

## Conventions

- **Requests** are validated with a zod schema per body in `app.ts`; the first problem becomes `400 invalid-request`.
  The environment is parsed the same way in `config/env.ts`.
- **Errors** are thrown as `ApiError(status, code, message, type?, details?)` from `lib/errors.ts`. Every error has
  the shape `{"error": {"code", "message"}}`, plus `type` and `details` for an answer the model did not give
  (`model-declined`, `answer-empty`). `details` never holds an AWS error's message. Anything else thrown is logged for the operator and becomes
  `500 internal` for the client, or `503 unavailable` when an answer fails.
- **The stream** is `meta`, `delta`…, `citations`, `done`; an `error` event ends it early. Catch errors inside the
  stream's callback, not in `streamSSE`'s `onError`, which would also send the raw error message (with account IDs and
  ARNs) to the client.
- **The caller** comes from `requestContext.authorizer`: `sub`, `clientId`, `email`, `groups` (space-separated). Only
  `server.ts` sets `devCaller`.
- **Logs** are one JSON line per event through `log()` (`lib/log.ts`), with an `outcome`. Never log the question, the
  answer, the email or a token; use `errorDetail(error, [question, answer])` to cut them out of an error message before
  logging it.
- **Refused tokens** are logged as `token-refused` with a `reason`, read in `aws/cognito.ts` from the class of what
  `aws-jwt-verify` threw (`instanceof`, never `name`: the bundle is minified). The authorizer imports `lib/log.ts`, not
  `aws/deps.ts`, so it bundles no SDK clients.
- **The audit log** is read only by members of `AUDIT_GROUP`, which only the audit function is given. Each read is
  logged as `audit-read` with the viewer's `sub`, never what it returned.
- **History** (`/chat/history…`) is always the token's own `sub`, never a parameter. It maps audit entries field by
  field, so nothing the audit log adds (email, client, cost, tokens, model, guardrail) reaches it.
- **Writes after an answer are best-effort.** A turn, record or audit entry that fails to save is logged as
  `write-error`, and `done` still follows.
- **Budget time** is Melbourne's (`lib/time.ts`): a caller's cap, and the month, renew at midnight there. Records are
  filed by UTC date.
- **IDs** are `c_` (conversation) and `x_` (exchange) plus 32 hex characters (`lib/ids.ts`); requests are checked
  against that pattern.
- **`ConverseStream` gets no `temperature`** or other sampling parameter: Claude Haiku 5.5 and Sonnet 5.5 refuse any
  but their defaults. Thinking stays on; `ANSWER_EFFORT` sets how much, and it counts towards `MAX_ANSWER_TOKENS`.
- **The guardrail checks the question** and the answer (`docs/guardrail.md`). `/chat` takes 1,000 characters at
  most: the grounding check refuses a longer query. The trace tells a masked answer from a blocked one, and holds the
  unmasked values: never log or keep it.
- **Spend is read with three consistent `GetItem` calls**, not a batch: a throttled batch can drop counters and read
  as nothing spent.
- **`/documents/{id}` does not decode its ID**: Hono already has.
- **Holds:** if answering fails, settle at what is known to be spent: nothing before retrieval, the retrieval until
  Bedrock accepts the model call, the whole hold after. A call Bedrock refuses bills nothing.

## Log outcomes are an interface

Alarms count `outcome` values through metric filters. Renaming one silently stops its alarm; see the change-together
steering.

| `outcome`                                | Logged by                                | Counted by                                             |
| ---------------------------------------- | ---------------------------------------- | ------------------------------------------------------ |
| `answered`, `not-covered`                | chat, for each answer                    |                                                        |
| `stream-error`, `answer-error`           | chat, with the error's `code`            | `AnswersFailedAlarm` when `code` is `unavailable`      |
| `error`                                  | either API function, an unexpected error | `AnswersFailedAlarm`, for the chat function's          |
| `settle-error`, `write-error`            | chat, after an answer                    | `WritesFailedAlarm`                                    |
| `audit-read`                             | audit, for each read                     |                                                        |
| `parameter-error`                        | chat, when SSM cannot be read            |                                                        |
| `over-limit`                             | chat, with `caller` and `limit`          | `MonthlyBudgetNearlySpentAlarm`, `CallerCapSpentAlarm` |
| `token-refused`                          | authorizer, with its `reason`            |                                                        |
| `started`, `job-running`, `job-complete` | ingest run, `job-complete` with counts   |                                                        |
| `job-failed`                             | ingest run                               | `IngestJobsFailedAlarm`                                |

`over-limit` is logged once a day for each caller and once a month for the month, by the first answer asked once spend
has reached the `limit`, `caller` (the daily cap) or `month` (95% of the month's budget), with `spentUsd` and
`limitUsd`; the answer goes ahead. `token-refused` names its `reason`: `expired`, `wrong-client`, `invalid`,
`keys-unavailable` or `unexpected`. `job-complete` carries `documentsFailed` and `metadataMissing`. No alarm counts
those two; only the two alarms on `over-limit` notify anyone, on the stage's alerts channel once it names one, as
they fire.

## The Sonar table

One DynamoDB table, `OrcaSonarTable-<stage>`, keyed `pk` and `sk`, with TTL on `expiresAt` (epoch seconds).

| Item                         | `pk`                 | `sk`                               | Expires                    |
| ---------------------------- | -------------------- | ---------------------------------- | -------------------------- |
| a caller's spend today       | `spend`              | `caller#<sub>#<YYYY-MM-DD>`        | 40 days after last change  |
| the month's spend            | `spend`              | `month#<YYYY-MM>`                  | 400 days after last change |
| a conversation's turn        | `conversation#<c_…>` | `turn#<ISO time>`, with `owner`    | 30 days                    |
| an exchange in the audit log | `audit#<c_…>`        | `<ISO time>#<x_…>`, with `auditPk` | 30 days                    |
| the stale mark               | `ingest`             | `stale`, with `at` and `revision`  | never                      |
| the job started for the mark | `ingest`             | `job`, with `jobId` and `revision` | never                      |

- The two spend counters change together in one transaction, and a hold is never refused. A caller's or the month's
  counter over its limit gets `overAt`, set only where it is not set yet, so one answer logs `over-limit` for it.
- Index `audit-by-time` (`auditPk`, `at`) lists audit entries by time. Index `audit-by-caller` (`callerId`, `at`)
  lists one caller's entries for history, projects only `conversationId`, `question` and `outcome`, and only the query
  function may query it.

## Tests

- Route, stream, budget and accounting tests run the Hono app on `fakeDeps()` from `testing/fakes.ts`.
- AWS adapters are tested against `aws-sdk-client-mock` in `aws/adapters.test.ts`.
- `openapi.test.ts` fails when `openapi.yaml` and `ROUTES` disagree, or when an error code is missing from the
  contract.
- No test calls AWS.
