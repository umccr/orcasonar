# API

Version 1 lives under `https://orcasonar.ccgcm.dev/api/v1` in dev, and will live under
`https://orcasonar.ccgcm.org/api/v1` in prod, which is not deployed yet. The OpenAPI contract is
[app/schema/openapi.yaml](../app/schema/openapi.yaml); a test keeps it in step with the routes the API serves.

## Browsing the API

Each stage serves its contract beside the API, with no token: Swagger UI at `/schema/swagger-ui/`, as on
[orcasonar.ccgcm.dev](https://orcasonar.ccgcm.dev/schema/swagger-ui/), and the contract as JSON at
`/schema/openapi.json`, for clients and code generators. The served contract names one server, `/api/v1` on the same
host, so "Try it out" calls the stage that served the page. For an endpoint that needs a token, choose **Authorize**
and paste an ID token; the page keeps it only until you close it. Swagger UI loads from jsDelivr at a pinned version,
checked against its hashes, under a Content-Security-Policy that allows nothing else.

## Authentication

Send a Cognito ID token from the stage's `ccgcm-auth-<stage>` pool as `Authorization: Bearer <token>`, issued to an
allowed app client: the docs site's `ccgcm-docs-<stage>` or the portal's `ccgcm-portal-<stage>`. In dev the portal's
client also serves portal apps run on a developer's machine, at `http://localhost:3000`. CORS allows only deployed
hosts, so a local app's dev server proxies its calls. A missing, expired or foreign token, such as one from the pool's
other clients, gets `401`: refresh it and retry once. `/health` and `/schema/` need no token.

The authorizer passes the reader's `sub`, client ID, email and groups to the functions; the email is kept only in
the [audit log](#the-audit-log), which also needs the reader's group.

## Asking a question

```http
POST /api/v1/chat HTTP/1.1
Host: orcasonar.ccgcm.dev
Origin: https://docs.ccgcm.dev
Authorization: Bearer eyJraWQiOi…
Accept: text/event-stream
Content-Type: application/json

{"query": "How do I add a site to docs.umccr.org?", "sites": ["platform"]}
```

| Field            | Meaning                                                                 |
| ---------------- | ----------------------------------------------------------------------- |
| `query`          | the question, 1 to 1,000 characters                                     |
| `conversationId` | optional: the `conversationId` of an earlier answer, to ask a follow-up |
| `sites`          | optional: limit to these docs sites (slugs)                             |
| `mode`           | optional: `ask`, the only mode in release 1                             |

With `Accept: text/event-stream`, the answer streams as server-sent events, in this order:

```text
event: meta
data: {"exchangeId":"x_…","conversationId":"c_…"}

event: delta
data: {"text":"Add one entry to the site registry"}

event: citations
data: [{"id":"platform:onboarding","title":"Onboarding a repository","url":"https://docs.ccgcm.dev/platform/onboarding/","site":"platform","snippet":"…","score":0.82,"ref":1}]

event: done
data: {"usage":{"inputTokens":4920,"outputTokens":388},"costUsd":0.0095}
```

`delta` repeats. An `error` event (`{"code","message"}`, with [`type` and `details`](#errors) for some errors) ends
the stream early: keep what arrived and show the error.
Without the `Accept` header, the response is one JSON object with `exchangeId`, `conversationId`, `answer`,
`citations`, `usage` and `costUsd`. `costUsd` is what the answer cost in US dollars, as the budget counts it: the
model's tokens, the guardrail's checks and the retrieval. The limits never refuse an answer; going over them warns the
team.

Deltas arrive in bursts. The guardrail checks the answer about 1,000 characters at a time before releasing it, so a
short answer often arrives at once, several seconds after the question. A client that wants the answer to appear as it
is written should pace the text itself.

The [guardrail](guardrail.md) can refuse the question, or replace the answer, with its own message and no citations.
It masks email addresses and phone numbers in an answer as `{EMAIL}` and `{PHONE}`; the answer keeps its citations.

An answer that reaches its [length limit](#limits) ends with "(This answer was cut short at its length limit.)" and
keeps its citations. The model can also decline a question, through Claude's own safety checks: the stream then ends
with an `error` event, `unavailable`, of type `model-declined`, whose message says the model declined. Asking again in
other words may help. A model that stops before writing any of the answer ends it the same way, as `answer-empty`.

The answer is Markdown: paragraphs, lists, emphasis, code, links and now and then a small table. `[n]` cites the
citation whose `ref` is n; citations are listed in the order the answer first cites them, so `ref` is not their
position. Render the answer with a Markdown renderer that passes no raw HTML through, or show it as text; never insert
it into a page as HTML. Titles and snippets are plain text. Citation URLs point at the stage's docs site,
`docs.ccgcm.dev` in dev, where `make ingest-dev` points them; a client on another docs host should rewrite the origin
to its own.

## Other endpoints

| Endpoint              | Request                                                         | Response                                                           |
| --------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------ |
| `POST /search`        | `{query, topK?, sites?}`; `topK` 1 to 20, default 8             | `{results: [{id, title, url, site, snippet, score}]}`              |
| `GET /documents/{id}` | a citation's `id`, URL-encoded, such as `platform%3Aonboarding` | `{id, site, title, url, updated, markdown}`                        |
| `POST /feedback`      | `{exchangeId, rating: "up" or "down", comment?}`                | `204`                                                              |
| `GET /health`         | no token; answered by API Gateway, never reaches a function     | `{status: "ok", version, stage}`; `version` is the deployed commit |

## Your history

A reader's own conversations from the last 30 days, so a chat panel can list them and show one again. The caller is
always the token's, never a parameter, so no one reads another reader's history. History holds only what the reader
saw: no email, client, cost, tokens or model. Questions that failed are left out.

| Endpoint                             | Query                                      | Response                                                                                                                                                                                                |
| ------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /chat/history`                  | `limit?` (1 to 100, default 50), `cursor?` | `{items: [{conversationId, title, startedAt, lastAt, questions}], nextCursor?}`, most recently active first; `title` is the conversation's first question                                               |
| `GET /chat/history/{conversationId}` |                                            | `{conversationId, exchanges: [{exchangeId, at, question, sites?, answer, citations: [{ref, id, title, url, site, snippet, score}]}]}`, oldest first; `403` for another reader's, `404` for one it lacks |

To continue a conversation, send its `conversationId` with the next question to `POST /chat`. Citations are the ones
the reader was shown, numbered as the saved answer cites them; answers saved before whole citations were kept cite
`{id, url, score}` only.

For the next page, pass `nextCursor` as `cursor`. A cursor keeps the first page's window, never reaching back past 30
days, and each conversation is listed once across the pages. A question is saved once it is answered, up to five
minutes after it was asked; a conversation it makes more recent stays where the first page placed it, and one that
first appears after the first page waits for the next first page.

## The audit log

For administrators: who asked what, how it was answered and what it cost, for the last 30 days. Who may read it is
`AUDIT_GROUP` in `infrastructure/stage/config.ts`, a comma-separated list of Cognito groups: members of `admin` or
`devs` in dev, and of `admin` in prod; anyone else gets `403 forbidden`. The groups come in the ID token, from the
pool's pre-token Lambda. It holds answered, not-covered and failed exchanges; requests refused as invalid are not
kept.

| Endpoint                                    | Query                                                                                                                | Response                                                                                                                                                                                                          |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /audit/exchanges`                      | `from?`, `to?`, `caller?` (a `sub` or an email, in any case), `outcome?`, `limit?` (1 to 100, default 50), `cursor?` | `{from, to, items: [{exchangeId, conversationId, at, caller: {id, email, clientId}, outcome, errorCode?, question, answerPreview, sites, citations, costUsd, guardrail, latencyMs}], nextCursor?}`, newest first  |
| `GET /audit/conversations`                  | the same as `/audit/exchanges`                                                                                       | `{from, to, total, items: [{conversationId, caller, startedAt, lastAt, firstQuestion, questions, answered, notCovered, failed, sites, inputTokens, outputTokens, guardrailInterventions, costUsd}], nextCursor?}` |
| `GET /audit/conversations/{conversationId}` |                                                                                                                      | `{conversationId, exchanges: [...]}`, oldest first, each with its caller, the whole answer, its sources, model, tokens and cost; `404` for a conversation the audit log does not hold                             |
| `GET /audit/usage`                          | `from?`, `to?`                                                                                                       | `{from, to, totals: {people, questions, costUsd}, callers: [{id, email, questions, answered, notCovered, failed, costUsd, inputTokens, outputTokens, lastAt}]}`, readers with the most questions first            |

`from` and `to` are UTC dates or ISO times in UTC; a date alone is the start of that day for `from` and its end for
`to`. The window defaults to the week up to now and spans at most 31 days. `answerPreview` is the answer's first 280
characters; a failed exchange has its `errorCode`, its `errorType` when its error had one, and no answer. For the next page, pass `nextCursor` as `cursor` with
the same `caller`, `outcome` and `limit`; the cursor keeps the window. `guardrail` is `intervened`, `masked` or `none`
([guardrail.md](guardrail.md#how-it-works)); `guardrailInterventions` counts `intervened` only.

`/audit/conversations` has a row for each caller in each conversation active in the window, most recently active
first, adding up their exchanges in the window. Only its owner can continue a conversation, so another caller's row
holds follow-ups refused as `forbidden`. A conversation that began before the window counts only the exchanges inside
it; `/audit/conversations/{conversationId}` has all of it. `outcome` keeps the rows with at least one exchange that
ended that way, and `total` counts every matching row across the pages.

```http
GET /api/v1/audit/exchanges?caller=someone%40example.org&limit=20 HTTP/1.1
Host: orcasonar.ccgcm.dev
Authorization: Bearer eyJraWQiOi…
```

## Errors

Every error has one shape, `{"error": {"code", "message"}}`, including those API Gateway returns
itself, such as for a missing token, a request WAF blocked, throttling or an unknown endpoint. An answer the model did
not give also has `type` and `details`, under `503 unavailable`:

```json
{
  "error": {
    "code": "unavailable",
    "message": "The model declined to answer this question. Try asking it another way.",
    "type": "model-declined",
    "details": { "model": "au.anthropic.claude-haiku-5-5", "stopReason": "content_filtered" }
  }
}
```

| `type`           | When                                                                                                 | `details`                                                              |
| ---------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `model-declined` | the model's safety checks declined the question; asking it in other words may help                   | `model`, and Bedrock's `stopReason`                                    |
| `answer-empty`   | the model stopped before writing any of the answer, as when its thinking used the whole length limit | `model`, and `stopReason` and `maxTokens` when it stopped at the limit |

| Status | `code`            | When                                                                                                           |
| ------ | ----------------- | -------------------------------------------------------------------------------------------------------------- |
| 400    | `invalid-request` | the body or the query fails validation                                                                         |
| 401    | `unauthorized`    | no token, an expired one, or one from a client that is not allowed                                             |
| 403    | `forbidden`       | WAF blocked the request, the conversation belongs to another caller, or the caller is not in the audit group   |
| 404    | `not-found`       | no such document, conversation or endpoint                                                                     |
| 429    | `throttled`       | too many requests per second                                                                                   |
| 500    | `internal`        | an unexpected error                                                                                            |
| 503    | `unavailable`     | Bedrock is throttling, the answer stopped early, the model declined, or too many answers were starting at once |

## Limits

| Limit                | Value                                                              |
| -------------------- | ------------------------------------------------------------------ |
| Question length      | 1,000 characters for `/chat`, 2,000 for `/search`                  |
| Conversation history | the last 6 turns                                                   |
| Passages per answer  | 8                                                                  |
| Answer length        | 3,000 output tokens, the model's thinking included                 |
| Search results       | `topK` up to 20                                                    |
| Stream duration      | 5 minutes                                                          |
| Rate                 | 20 requests per second per stage, 300 per five minutes per address |
