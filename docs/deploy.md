# Deploying OrcaSonar

Every step to deploy OrcaSonar in UniMelb's `umccr-intelligence-prod` account: the prerequisites, the two pipelines
that deploy dev's stage stacks, the documents, and connecting docs.ccgcm.dev. Operating it afterwards is in the
[runbook](runbook.md). docs.ccgcm.dev is deployed from `umccr/frontend-unimelb`, whose guide is its
`docs/docs-deploy.md`.

> The commands below print account IDs, ARNs, bucket names and tokens. Keep them in your terminal or a private note:
> never paste them into this repository, a pull request or an issue.

## What gets deployed

Both stages run in `umccr-intelligence-prod`: dev at `https://orcasonar.ccgcm.dev/api/v1` now, and prod at
`orcasonar.ccgcm.org` later ([step 7](#step-7-prod)). Two pipelines in the same account deploy the stage stacks, one
pipeline for each stack.

| Piece                                                                                                                                                                                                                                                                     | Deployed by                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| The stateful stack: the Sonar KMS key (`alias/orcasonar-<stage>`), both buckets, table `OrcaSonarTable-<stage>`, knowledge base and guardrail `orcasonar-<stage>`, its `/orcasonar/<stage>/` parameters                                                                   | the `OrcaSonarStateful` pipeline                                                                                                |
| The stateless stack: the API `OrcaSonarApi-<stage>` at the stage's hostname with WAF, its DNS record, the seven functions, budget `orcasonar-bedrock-<stage>` with its action, the alarms and the budget topic, and the [docs ingest pipeline](#the-docs-ingest-pipeline) | the `OrcaSonarStateless` pipeline                                                                                               |
| The pipelines, in the toolchain stacks `OrcaSonarStatefulStack` and `OrcaSonarStatelessStack`; each pipeline then updates itself from the code it builds                                                                                                                  | `pnpm cdk-stateful deploy` and `pnpm cdk-stateless deploy`, by hand, once                                                       |
| The certificate, and the parameters that come from other accounts: the hostname, the DNS zone and its delegation role, the Cognito pool and clients                                                                                                                       | `umccr/infrastructure-unimelb`'s `umccr-intelligence/orcasonar-<stage>`                                                         |
| API Gateway's CloudWatch role, which the access logs need: one for the whole account                                                                                                                                                                                      | `umccr/infrastructure-unimelb`'s `umccr-intelligence/orcasonar-dev`                                                             |
| The GitHub connection the pipelines read the repository through, shared with the account, and `/github-connections/umccr/arn`, which names it                                                                                                                             | `umccr/infrastructure-unimelb`'s toolchain account and `umccr-intelligence/github-connections`                                  |
| The documents in the ingest bucket                                                                                                                                                                                                                                        | the docs ingest pipeline, for each release published to the stage's docs site; `make ingest-dev`, by hand, for the first upload |
| The announcements of those releases, and the rule that forwards them to this account                                                                                                                                                                                      | `umccr/frontend-unimelb`'s docs site pipelines                                                                                  |

The stage stacks' CloudFormation names start with the stage's ID, `Dev-OrcaSonarStatefulStack` and
`Dev-OrcaSonarStatelessStack`, and `cdk deploy` selects them by construct path, `Dev/OrcaSonarStatefulStack` and
`Dev/OrcaSonarStatelessStack` (`Prod` for prod). The names are fixed once deployed: renaming the stateful stack would
create a new, empty knowledge base and new buckets. Every other name that must be unique in the account carries the
stage's slug: the parameters under `/orcasonar/dev/`, the key alias `alias/orcasonar-dev`, the API `OrcaSonarApi-dev`
and the metric namespace `OrcaSonar/dev`. The stateless stack reads the parameters the stateful stack writes, so **the
stateful stack deploys first**: the stateful pipeline's first run deploys dev before the stateless pipeline exists.

### The pipelines

`OrcaSonarStateful` and `OrcaSonarStateless`, built by `infrastructure/toolchain/`, in toolchain stacks named
`OrcaSonarStatefulStack` and `OrcaSonarStatelessStack`: the stage stacks' names without the stage's prefix, so always
name a stack in full.

- **Source**: `umccr/orcasonar` at `PIPELINE_BRANCH` in `infrastructure/stage/config.ts`, read through the connection
  that `/github-connections/umccr/arn` names: `main`, so only a push to `main` deploys. The pipelines were first
  deployed from the migration's branch and built it, deploying each push to dev, until they were held at `Build`; they
  move to `main` when they are released after the merge ([merging the migration](#merging-the-migration)).
- **Stages**: `Source`; `Build`, the tests then `cdk synth`; `UpdatePipeline`, where the pipeline updates itself to
  the pushed code, and restarts if that changed it; `Assets`, the stateless pipeline's function code; then `Dev`.
  `Prod` comes once `DEPLOYED_STAGES` names `PROD`, opened by the `PromoteToProd` approval, which waits 60 minutes.
- **What starts them**: a push to the branch, unless it changes only files the pipeline ignores. Both ignore `docs/`,
  Markdown, `docs-site.yml`, `scripts/` and the other pipeline's stacks; the stateful pipeline also ignores `app/`.
- **Notifications**: none yet (`PIPELINE_NOTIFICATIONS`), so check each run yourself
  ([later deploys](#later-deploys)). They post to Slack once the account has an AWS Chatbot channel for build alerts.

`pnpm cdk-stage` builds the same stage stacks without a pipeline, under the same names, for an emergency
([by hand](#by-hand-in-an-emergency)).

### The docs ingest pipeline

Each release that `umccr/frontend-unimelb` publishes to the stage's docs site reaches the index without anyone running
`make ingest-dev`. Every part of it on this side is in the stateless stack (`infrastructure/stage/docs-ingest.ts`):

```text
frontend-unimelb, after each publish ─▶ its default bus ─▶ its forwarding rule, through an IAM role
  ─▶ orcasonar-docs-<stage>, this account's bus ─▶ AnnouncementRule ─▶ IngestDispatchFunction
  ─▶ orcasonar-docs-fetch-<stage>: clone the commit, zip it to sources/<slug>/<commit>.zip
  ─▶ OrcaSonarDocsIngest-<stage>: Source ─▶ Export (export-kb) ─▶ Ingest (sync into docs/<slug>/)
  ─▶ the schedule's next ingestion job, as for make ingest-dev
```

- **The announcement**: an event with `source` `ccgcm.docs` and `detail-type` `Docs Site Published`, from
  frontend-unimelb's account, whose `detail` names the stage, the site's slug and repository, the commit, the site's
  release number, the docs-toolkit release and the site's settings file. The bus's policy accepts only that account,
  source and detail type, and the rule passes on only the stage's own.
- **The dispatch function** ingests only the sites in `INDEXED_SITES` (`infrastructure/stage/config.ts`), each from
  the repository listed there, and ignores the others. It keeps each site's newest release in the table, and ignores
  an older one: frontend-unimelb announces after every publish step that ran, including one that published nothing
  new. Then it starts the fetch build on the release's repository and commit.
- **The fetch build** clones that commit through the shared GitHub connection the pipelines use, zips it without
  `.git`, and starts the pipeline on that object. Nothing else starts the pipeline: it has no trigger of its own.
- **The pipeline** runs one release at a time (`QUEUED`). `Export` installs the announced docs-toolkit release, a tag
  or a full commit, never the latest, exports the site with `export-kb` and points its links at the stage's docs site;
  it cannot write the ingest bucket. `Ingest` mirrors the export into `docs/<slug>/`, the only prefix its role may
  write, and refuses to delete more than half of a site's documents unless the run's `ALLOW_MASS_DELETE` is `1`
  ([runbook](runbook.md#a-docs-ingest-run-failed)). Neither starts an ingestion job: the schedule does.
- **The sources** stay 30 days in the stack's source bucket, so a run can be started again on the same object.

To index another site, add it to `INDEXED_SITES` and to `site_source` in `scripts/ingest-docs.sh`, which a test keeps
in step, with a repository in the `umccr` organisation, which the connection reaches; then upload it once with
`make ingest-dev SITES=<slug>`, or wait for its next release. Removing a site leaves its documents
([runbook](runbook.md#remove-a-sites-documents)).

## Before you start

| For                                                             | You need                                                                                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Checks, the Terraform unit, and the pipelines' toolchain stacks | admin on `umccr-intelligence-prod` through AWS SSO                                                                                    |
| Accepting each Claude model's agreement, once                   | an admin of the account who may subscribe in AWS Marketplace, with the go-ahead of whoever may accept licence terms for UniMelb on it |
| The data-retention setting and its SCP                          | an AWS organisation administrator, in UniMelb's cloud team                                                                            |

The examples use the SSO profile `umccr-intelligence-prod-admin`; use yours if it is named differently.

```sh
aws sso login --sso-session unimelb-sso
export AWS_PROFILE=umccr-intelligence-prod-admin AWS_REGION=ap-southeast-2
aws sts get-caller-identity --query Account --output text   # umccr-intelligence-prod, as infrastructure/shared/platform.ts names it
```

**Tools:** the AWS CLI v2, Node.js 24 from nvm (24.12 or later for `make ingest-dev`), pnpm through Corepack
(`corepack enable`), which uses the version `package.json` pins, [pre-commit](https://pre-commit.com), whose git hook
`make install` installs, `git`, `curl` and `dig`. The functions are bundled with the repository's own esbuild, so
Docker is not needed. `make ingest-dev` also needs `perl`, and checkouts of `docs-toolkit`, `docs-platform`,
`management-knowledgebase` and `orcasonar` ([step 5](#step-5-documents)).

The account needs no VPC: the functions run outside one, and call only AWS APIs and the Cognito pool's public signing
keys.

A read-only check of the account on 2026-12-16 found its Control Tower stacks and the GitHub connections' parameters,
and nothing else: no CDK bootstrap, no `/orcasonar/` parameters, no certificate, no API Gateway CloudWatch role and no
pipelines. Both connections were `AVAILABLE`. On 2026-12-14, the Australian Claude profiles were `ACTIVE`, but no
Claude model's agreement was accepted; Haiku 5.5's and Sonnet 5.5's were on 2026-12-16 ([model access](#model-access)).
Data retention was `inherit`.

## Order

```text
1. Prerequisites: the Terraform unit (the certificate, the parameters, API Gateway's CloudWatch role), the CDK
   bootstrap, the GitHub connection, the Claude model agreements (manual), data retention
2. Pre-flight checks, read-only
3. The stateful pipeline: deploy it; its first run deploys dev's stateful stack
4. The stateless pipeline: deploy it once step 3's run has deployed dev; its first run deploys dev's stateless stack
5. Documents: upload them with make ingest-dev; run the docs ingest pipeline once by hand; then deploy
   frontend-unimelb's forwarding to the bus, never before step 4 has created it
6. Connect docs.ccgcm.dev: try the API with a token; once dev runs from main, point the chat panel at it
7. prod: later
```

---

## Step 1: Prerequisites

### The Terraform unit

One unit in `umccr/infrastructure-unimelb`, `terraform/stacks/accounts/umccr-intelligence/orcasonar-dev`, applied with
`../../tg apply` from its folder. Its account's README lists what it creates and how to check it.

- It issues the certificate for `orcasonar.ccgcm.dev` in ap-southeast-2, since a regional API Gateway domain takes its
  certificate from its own Region, and validates it through `ApexCcgcmDevRoute53Role` in `umccr-dns-prod`.
- It writes the [parameters](#parameters) that come from other accounts, with the values copied into its
  `terragrunt.hcl`, as `umccr-frontend/docs-dev` does.
- It sets API Gateway's CloudWatch role ([logging](#api-gateway-logging)). That is one setting for the whole account,
  so it stays out of OrcaSonar's stacks, and prod's API will log through it too.

The stateful stack does not need the unit; the stateless stack does.

### The CDK bootstrap

Once for the account, with the default execution policy and no `--trust`, as in the frontend account. The pipelines
run in this account, so they deploy with its own bootstrap roles.

```sh
pnpm cdk-stage bootstrap "aws://$(aws sts get-caller-identity --query Account --output text)/ap-southeast-2"
```

### The GitHub connection

The pipelines read the repository through the connection to the `umccr` GitHub organisation that UniMelb's toolchain
account owns and shares with this account through AWS RAM. `umccr/infrastructure-unimelb`'s
`umccr-intelligence/github-connections` unit writes its ARN to `/github-connections/umccr/arn`, where the pipelines
read it. Both are in place. The connection must be `AVAILABLE`, and the AWS Connector for GitHub app, installed in the
`umccr` organisation, must be allowed to read `umccr/orcasonar`; the first run's `Source` action shows whether it is.

CDK grants a pipeline's source only `codestar-connections:UseConnection`, so the pipeline construct adds
`codeconnections:UseConnection`, for connections whose ARNs have the newer prefix, as the shared ones do.

### Model access

Answers come from Claude Haiku 5.5 through the Australian cross-Region inference profile, and Claude Sonnet 5.5 is
allowed too. Both profiles must be active, their IDs must match `ANSWER_MODEL_ID` and `ALLOWED_MODEL_IDS` in
`infrastructure/stage/config.ts`, and the models behind them must be authorised for the account:

```sh
aws bedrock list-inference-profiles --output table --query \
  "inferenceProfileSummaries[?starts_with(inferenceProfileId, 'au.anthropic')].[inferenceProfileId, status]"
for region in ap-southeast-2 ap-southeast-4; do
  for model in anthropic.claude-haiku-5-5 anthropic.claude-sonnet-5-5; do
    aws bedrock get-foundation-model-availability --region "$region" --model-id "$model" --output text \
      --query "[modelId, agreementAvailability.status, authorizationStatus, entitlementAvailability]"
  done
done   # each: AVAILABLE, AUTHORIZED, AVAILABLE
```

Keep the model IDs as separate words in the loop, as here. zsh does not split a variable's value, so
`for model in $MODELS`, with `MODELS="a b"`, passes both IDs as one, which Bedrock calls an invalid model identifier.
Use an array, `MODELS=(a b)` with `"${MODELS[@]}"`, instead.

If a profile ID differs, change `config.ts` before deploying.

Claude models on Bedrock are third-party models, sold through AWS Marketplace. Before an account can call one, it
needs a Marketplace agreement for that model, which accepts the model's
[licence terms](https://aws.amazon.com/legal/bedrock/third-party-models/) and starts pay-per-use billing through the
management account's consolidated billing; nothing is charged until the model is called. An agreement covers one model
in one account, in every Region where the model is offered. Both stages share `umccr-intelligence-prod`, so one
agreement for each of Haiku 5.5 and Sonnet 5.5 serves dev and prod. A model older than Claude Opus 4.7, such as Claude
Haiku 4.5, also needs Anthropic's use-case form, once per account, or once in the organisation's management account
for every member account ([model access](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html),
read on 2026-12-16). Haiku 5.5 and Sonnet 5.5 do not.

Bedrock creates an agreement itself on the first call by someone who may subscribe in Marketplace
(`aws-marketplace:Subscribe`, `Unsubscribe` and `ViewSubscriptions`). The chat role deliberately may not, because a
service role should not accept licence terms or start billing for UniMelb, and CloudFormation has no resource for
agreements or the form (checked on 2026-10-15, with aws-cdk-lib 2.273). So until an administrator accepts, every
answer fails: `agreementAvailability` stays `NOT_AVAILABLE`, and the log says the role "is not authorized to perform
the required AWS Marketplace actions". Search works meanwhile. Once an agreement exists, the chat role calls the model
with its own permissions.

An agreement for another model does not help. On 2026-12-16, dev's answers failed in exactly this way after Haiku 5.5's
and Sonnet 5.5's agreements were accepted, because the deployed stack still answered with Claude Sonnet 5, whose
agreement was not. Check the model the chat function uses, in its `ANSWER_MODEL_ID`:

```sh
FUNCTION=$(aws lambda list-functions --output text \
  --query "Functions[?starts_with(FunctionName, 'Dev-OrcaSonarStatelessStack-ChatFunction')].FunctionName")
aws lambda get-function-configuration --function-name "$FUNCTION" \
  --query 'Environment.Variables.ANSWER_MODEL_ID' --output text
```

Accept once per model: before the first answer, and before `config.ts` moves to a model the account has not accepted
([runbook](runbook.md#move-to-another-claude-model)).

#### Accepting: the manual steps

**Who:** an administrator of `umccr-intelligence-prod` who may subscribe in AWS Marketplace (`AWSAdministratorAccess`
includes it), once whoever may accept licence terms for UniMelb on this account has agreed. Accepting accepts each
model's licence terms in UniMelb's name and starts pay-per-use billing, so the question is authority, not access: get
the go-ahead in writing first.

1. **Check what is missing**: run the check above.

2. **Read each model's licence terms.** This only prints links to them:

   ```sh
   export AWS_PROFILE=umccr-intelligence-prod-admin AWS_REGION=ap-southeast-2
   for model in anthropic.claude-haiku-5-5 anthropic.claude-sonnet-5-5; do
     aws bedrock list-foundation-model-agreement-offers --model-id "$model" \
       --query 'offers[0].termDetails.legalTerm.url' --output text
   done
   ```

3. **Accept them**, model by model:

   ```sh
   for model in anthropic.claude-haiku-5-5 anthropic.claude-sonnet-5-5; do
     offer=$(aws bedrock list-foundation-model-agreement-offers --model-id "$model" \
       --query 'offers[0].offerToken' --output text)
     aws bedrock create-foundation-model-agreement --model-id "$model" --offer-token "$offer"
   done
   ```

   Or, in the console, open the model in the Bedrock model catalog in ap-southeast-2 and send one short message from
   the playground: that first call creates the agreement.

   A model older than Claude Opus 4.7 needs Anthropic's use-case form first. In the console, the form appears when you
   first open such a model in the model catalog. With the CLI, check for it with
   `aws bedrock get-use-case-for-model-access` (`ResourceNotFoundException` means not submitted), and submit it with
   `aws bedrock put-use-case-for-model-access --form-data fileb://use-case.json`, where `use-case.json` holds
   `companyName`, `companyWebsite`, `intendedUsers` (`"0"` for internal users only), `industryOption`,
   `otherIndustryOption` and `useCases`.

4. **Check again**: the check above should show `AVAILABLE` in both Regions. On 2026-12-16, Haiku 5.5 and Sonnet 5.5
   showed it in Sydney and Melbourne within two minutes of accepting.

5. **Ask a question** in the chat panel, or with curl ([step 6](#step-6-connect-docsccgcmdev)). Nothing needs
   redeploying unless `config.ts` changed. The chat function's log shows how it went: `answered`, or `stream-error`
   with the error:

   ```sh
   GROUP=$(aws logs describe-log-groups --log-group-name-prefix Dev-OrcaSonarStatelessStack-ChatFunctionLogGroup \
     --query 'logGroups[0].logGroupName' --output text)
   aws logs tail "$GROUP" --since 15m --filter-pattern '{ $.outcome = "answered" || $.outcome = "stream-error" }'
   ```

6. **Record it** here, with who accepted and when:

| Account                   | Claude Haiku 5.5 | Claude Sonnet 5.5 | Accepted by                                             |
| ------------------------- | ---------------- | ----------------- | ------------------------------------------------------- |
| `umccr-intelligence-prod` | 2026-12-16       | 2026-12-16        | an account administrator, with `AWSAdministratorAccess` |

Claude Sonnet 5 and Haiku 4.5, which dev's first deploy named, were never accepted here, and the use-case form was never
submitted. The UMCCR accounts' agreements, accepted there on 2026-10-15, do not carry over.

To stop the account using a model later, deny it in IAM or with a service control policy. Deleting the agreement is
not enough: the next call by someone who may subscribe creates it again.

### The organisation's region policy

The `au.` profiles send each request to Sydney (ap-southeast-2) or Melbourne (ap-southeast-4), and neither model can
be called in Sydney alone. A service control policy that denies ap-southeast-4 therefore refuses the answers: `/chat`
answers `unavailable`, and the chat function's log shows `AccessDeniedException` with "an explicit deny in a service
control policy". On 2026-12-14, an IAM policy simulation of the admin role in `umccr-intelligence-prod` allowed Bedrock
calls in both Regions; a real answer has not been checked there yet.

```sh
aws ec2 describe-availability-zones --region ap-southeast-4 --query 'AvailabilityZones[0].ZoneName'   # allowed
```

If the organisation denies Melbourne, the exception AWS describes for
[cross-Region inference in multi-account environments](https://aws.amazon.com/blogs/machine-learning/enable-amazon-bedrock-cross-region-inference-in-multi-account-environments/)
lets the Australian profiles through while the rest of Melbourne stays denied:

```json
"ArnNotLike": { "bedrock:InferenceProfileArn": "arn:aws:bedrock:*:*:inference-profile/au.*" }
```

To see whether a policy is refusing answers:

```sh
aws cloudtrail lookup-events --lookup-attributes AttributeKey=EventName,AttributeValue=ConverseStream \
  --max-results 10 --query 'Events[].CloudTrailEvent' --output text | grep -o '"errorMessage":"[^"]*"'
```

### Data retention

OrcaSonar is designed for an account that keeps no prompts or answers at Bedrock: data-retention mode `none` in
ap-southeast-2, with an SCP that stops anyone changing it, so a model that requires retention refuses to run instead of
quietly retaining. An organisation administrator decides and sets both; nothing in this repository changes them.

```sh
aws bedrock get-account-data-retention   # mode: none is the design; the account had inherit on 2026-12-14
```

### Parameters

All under `/orcasonar/<stage>/`, `/orcasonar/dev/` for dev, so that the two stages in the account never share one.

| Parameter                                              | Written by                              | Used for                                                                                    |
| ------------------------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------- |
| `hostname`                                             | the `orcasonar-<stage>` unit            | the API's hostname: `orcasonar.ccgcm.dev` in dev                                            |
| `certificate_arn`                                      | the unit, which issues the certificate  | the API's custom domain: a certificate in ap-southeast-2 covering the hostname              |
| `dns/hosted_zone_id`, `dns/hosted_zone_name`           | the unit, copied from `umccr-dns-prod`  | the zone the API's alias record goes in; the stack reads the ID only                        |
| `dns/delegation_role_arn`                              | the unit                                | the role in `umccr-dns-prod` the stack assumes to write that record                         |
| `cognito/user_pool_id`                                 | the unit, copied from `umccr-auth-prod` | the authorizer's user pool: `ccgcm-auth-dev` in dev                                         |
| `cognito/client_ids/docs`, `cognito/client_ids/portal` | the unit, copied from `umccr-auth-prod` | the clients whose ID tokens the authorizer accepts: `ccgcm-docs-dev` and `ccgcm-portal-dev` |
| eight more, such as `knowledge-base-id`                | the stateful stack                      | the stateless stack: the key, table, buckets, knowledge base, data source, guardrail        |
| `ingest-bucket-name`                                   | the stateful stack                      | `make ingest-dev`, too, with `knowledge-base-id` and `data-source-id`                       |
| `api-url`                                              | the stateless stack                     | reference only: frontend-unimelb names the API in its own `SONAR_API_URLS`                  |

Their names are in `infrastructure/shared/platform.ts` (`platformParameters`) and `infrastructure/stage/constants.ts`
(`ssmParameters`). The pool's other clients are refused, and so is every other pool.

### API Gateway logging

Access logs need API Gateway's account-level CloudWatch role, which the `orcasonar-dev` unit sets. Without it, a
stage's deploy fails with access logs on (`ACCESS_LOGS` in `infrastructure/stage/config.ts`). Both stages have their
access logs on, and execution logs stay off. Check before the first deploy:

```sh
aws apigateway get-account --query cloudwatchRoleArn --output text   # None: not set
```

### Alerts

Only `MonthlyBudgetNearlySpentAlarm` and `CallerCapSpentAlarm`, spend over a limit, can notify anyone, as they fire and
not as they clear: the limits warn, and answers go on. They publish to the stage's alerts topic, named in
`ALERTS_TOPIC_NAMES` in `infrastructure/stage/config.ts`, which AWS Chatbot posts to the stage's Slack channel
(`alert-dev`, `alert-prod`). The stack names the topic but never sets its policy, whose default statement lets the
account's alarms publish. **No stage names one yet**: the topics and channels come later, from
`umccr/infrastructure-unimelb`'s `umccr-intelligence/alerts` unit, as `AwsChatBotTopic-alert-<stage>`. Until then no
alarm notifies anyone; their state is in CloudWatch, and the logs and the audit log say what failed
([runbook](runbook.md#an-alarm-fired)).

The AWS Budgets backstop's notices go to the stack's own topic, the `BudgetTopicArn` output, not to the channel's: AWS
Budgets may not publish there, and a budget's subscribers cannot change without replacing it. Nobody hears them until
one of these, so today a stage whose month is spent stops answering without telling anyone:

- **Email**: a team address, not a person's, in the stage's `ALERT_EMAILS` in `infrastructure/stage/config.ts`. After
  the deploy, the address must confirm the subscription before it hears anything.
- **Slack**: once the stage has a channel, add the budget topic to its AWS Chatbot channel configuration.

## Step 2: Pre-flight checks

All of these only read.

```sh
aws sso login --sso-session unimelb-sso
export AWS_PROFILE=umccr-intelligence-prod-admin AWS_REGION=ap-southeast-2
P=/orcasonar/dev

# a) The parameters the Terraform unit writes: InvalidParameters must be empty
aws ssm get-parameters --query InvalidParameters --names \
  $P/hostname $P/certificate_arn $P/dns/hosted_zone_id $P/dns/hosted_zone_name $P/dns/delegation_role_arn \
  $P/cognito/user_pool_id $P/cognito/client_ids/docs $P/cognito/client_ids/portal

# b) The certificate is in ap-southeast-2, issued, and covers the hostname
HOST=$(aws ssm get-parameter --name $P/hostname --query Parameter.Value --output text)   # orcasonar.ccgcm.dev
CERT=$(aws ssm get-parameter --name $P/certificate_arn --query Parameter.Value --output text)
aws acm describe-certificate --certificate-arn "$CERT" \
  --query 'Certificate.[Status, DomainName, join(`, `, SubjectAlternativeNames)]' --output text

# c) API Gateway's CloudWatch role: a role ARN, not None
aws apigateway get-account --query cloudwatchRoleArn --output text

# d) The CDK bootstrap: CREATE_COMPLETE or UPDATE_COMPLETE
aws cloudformation describe-stacks --stack-name CDKToolkit --query 'Stacks[0].StackStatus' --output text

# e) The pool's signing keys answer from the internet, as the authorizer fetches them: 200
POOL=$(aws ssm get-parameter --name $P/cognito/user_pool_id --query Parameter.Value --output text)
curl -s -o /dev/null -w '%{http_code}\n' "https://cognito-idp.ap-southeast-2.amazonaws.com/$POOL/.well-known/jwks.json"

# f) First deploy of the stage only: the names are free
dig +short "$HOST"                                                                        # no answer
aws apigateway get-domain-names --query "items[?domainName=='$HOST'].domainName"          # []
aws kms list-aliases --query "Aliases[?AliasName=='alias/orcasonar-dev'].AliasName"        # []
aws bedrock list-guardrails --query "guardrails[?name=='orcasonar-dev'].name"              # []
aws bedrock-agent list-knowledge-bases --query "knowledgeBaseSummaries[?name=='orcasonar-dev'].name"   # []
aws codepipeline list-pipelines --query "pipelines[?starts_with(name, 'OrcaSonar')].name"            # [] before step 3

# g) The GitHub connection: AVAILABLE
aws codeconnections get-connection --query Connection.ConnectionStatus --output text --connection-arn \
  "$(aws ssm get-parameter --name /github-connections/umccr/arn --query Parameter.Value --output text)"
```

| If                                                                            | Then                                                                                                  |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| the connection's parameter is missing, or the connection is not `AVAILABLE`   | [the GitHub connection](#the-github-connection): infrastructure-unimelb's toolchain account owns it   |
| a parameter is missing                                                        | apply the `orcasonar-dev` unit ([step 1](#the-terraform-unit)), or check you are in the right account |
| the certificate is not `ISSUED`, does not cover the hostname, or is elsewhere | stop: the custom domain needs all three; check the unit's validation record                           |
| `cloudwatchRoleArn` is `None`                                                 | apply the `orcasonar-dev` unit                                                                        |
| there is no `CDKToolkit` stack                                                | [bootstrap](#the-cdk-bootstrap) the account                                                           |
| the signing keys do not answer 200                                            | check the pool ID; every token would be refused                                                       |
| a name is taken                                                               | stop, and find out what owns it                                                                       |

## Step 3: The stateful pipeline

The pipelines build what is pushed to `PIPELINE_BRANCH`, not your checkout. So push first, and deploy the toolchain
stack from that same commit, with nothing uncommitted: the run that follows updates the pipeline to the pushed code,
and would undo anything else.

```sh
cd orcasonar
corepack enable
make install
make check-all && make test-all && make cdk-synth   # lint, formatting, types; jest with cdk-nag; the app's tests
git status --short --branch   # nothing to commit, and level with origin

export AWS_PROFILE=umccr-intelligence-prod-admin AWS_REGION=ap-southeast-2
pnpm cdk-stateful list   # OrcaSonarStatefulStack, and …/Dev/OrcaSonarStatefulStack (Dev-OrcaSonarStatefulStack)
pnpm cdk-stateful diff OrcaSonarStatefulStack     # first deploy: the pipeline, its roles, build projects and bucket
pnpm cdk-stateful deploy OrcaSonarStatefulStack   # review the IAM changes when asked, then answer y
```

Name the toolchain stack, so that nothing else is selected. CodePipeline starts a run when it creates the pipeline; if
none has started a minute later, start one with `aws codepipeline start-pipeline-execution --name OrcaSonarStateful`.
Follow it:

```sh
aws codepipeline get-pipeline-state --name OrcaSonarStateful \
  --query 'stageStates[].[stageName, latestExecution.status]' --output table
```

`Source`, `Build`, `UpdatePipeline` and `Dev` should each end `Succeeded`, and `Dev` creates
`Dev-OrcaSonarStatefulStack`. The first `Source` is the first use of the shared connection from this account. If a
stage fails, see [a pipeline run failed](runbook.md#a-pipeline-run-failed).

Then check the stage stack:

```sh
P=/orcasonar/dev
aws ssm get-parameters-by-path --path $P --recursive --query 'Parameters[].Name'   # the unit's eight and the stack's eight
KB=$(aws ssm get-parameter --name $P/knowledge-base-id --query Parameter.Value --output text)
DS=$(aws ssm get-parameter --name $P/data-source-id --query Parameter.Value --output text)
aws bedrock-agent get-knowledge-base --knowledge-base-id "$KB" --query knowledgeBase.status    # ACTIVE
aws bedrock-agent get-data-source --knowledge-base-id "$KB" --data-source-id "$DS" --query dataSource.status   # AVAILABLE
aws bedrock get-guardrail --guardrail-identifier \
  "$(aws ssm get-parameter --name $P/guardrail-id --query Parameter.Value --output text)" \
  --query '[name, status, version]'                                                           # orcasonar-dev, READY
```

## Step 4: The stateless pipeline

Deploy it once the stateful pipeline's `Dev` has succeeded: the stateless stack's deploy fails while a
`/orcasonar/dev/` parameter is missing, the stateful stack's or the unit's.

```sh
pnpm cdk-stateless diff OrcaSonarStatelessStack
pnpm cdk-stateless deploy OrcaSonarStatelessStack
aws codepipeline get-pipeline-state --name OrcaSonarStateless \
  --query 'stageStates[].[stageName, latestExecution.status]' --output table
```

Its stages are the stateful pipeline's, with `UnitAppTest` in `Build` and an `Assets` stage, which uploads the
functions' code before `Dev` creates `Dev-OrcaSonarStatelessStack`. Besides the API, `Dev` writes the API's alias
record into `ccgcm.dev` in `umccr-dns-prod`: a custom resource (`cdk-cross-account-route53`) assumes the delegation
role and upserts the record, and deletes it with the stack. Then check it from anywhere:

```sh
API=https://orcasonar.ccgcm.dev/api/v1
dig +short orcasonar.ccgcm.dev                         # addresses, once the record has propagated
curl -s "$API/health"                                  # {"status":"ok","version":"<pushed commit>","stage":"dev"}
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$API/search" \
  -H 'Content-Type: application/json' -d '{"query":"test"}'   # 401: every endpoint but /health needs a token
curl -s https://orcasonar.ccgcm.dev/schema/openapi.json | head -c 60; echo   # {"openapi":"3.1.0",…
curl -sI https://orcasonar.ccgcm.dev/schema/swagger-ui/ | grep -i '^content-type'   # text/html; charset=utf-8
curl -sI -X OPTIONS "$API/chat" -H 'Origin: https://docs.ccgcm.dev' \
  -H 'Access-Control-Request-Method: POST' | grep -i '^access-control-allow-origin'   # https://docs.ccgcm.dev
```

## Step 5: Documents

Two things write the documents: `make ingest-dev`, by hand, which uploads every site once now, and the
[docs ingest pipeline](#the-docs-ingest-pipeline), which ingests each release published after that
([from each release](#from-each-release)).

### The first upload

`make ingest-dev` exports the docs sites with docs-toolkit's `export-kb`, and uploads them under `docs/<slug>/` in dev's
ingest bucket. It is shaped like `umccr/frontend-unimelb`'s `make publish-dev`, which publishes the same sites to
docs.ccgcm.dev, with the same switches and the same checkouts, so the index and the site show the same commits.

```sh
cd orcasonar
export AWS_PROFILE=umccr-intelligence-prod-admin
make ingest-dev DRY_RUN=1   # export, then list what would be uploaded and deleted, changing nothing
make ingest-dev             # export and upload
```

- **The sites**: `SITES`, by default `platform management-knowledgebase orcasonar`; `make ingest-dev SITES=platform`
  exports one.
- **The checkouts**: by default `../../<repository>/main` from this repository's root, for `docs-toolkit`
  (`DOCS_TOOLKIT_DIR`), `docs-platform` (`PLATFORM_DIR`), `management-knowledgebase` (`KNOWLEDGEBASE_DIR`) and
  `orcasonar` (`ORCASONAR_DIR`). OrcaSonar's own docs come from `orcasonar/main`, not from the checkout you run it in.
  Each site is exported from its checkout's committed `HEAD`, with a warning when it has uncommitted changes, which are
  left out.
- **Node.js**: the toolkit needs 24.12 or later; `make ingest-dev DOCS_NODE="$(nvm which 24)"` when `node` is older.
- **The account**: the script refuses any account but `umccr-intelligence-prod`, and reads the bucket from
  `/orcasonar/dev/ingest-bucket-name` (`INGEST_BUCKET` overrides it).
- **The links**: `export-kb` links every page to `https://docs.umccr.org`, which it cannot be told otherwise yet, so
  the script rewrites those links, and each document's metadata `url`, to `https://docs.ccgcm.dev`, which serves the
  same paths. It stops if any is left.
- **Deletions**: each site's prefix is mirrored, so a page removed from the site leaves the index too. As the
  toolkit's own publish, it refuses to delete more than half of a site's documents unless `ALLOW_MASS_DELETE=1`.
- **`BUILD_ONLY=1`**: export and check only, with no AWS call, keeping the export and saying where.

Every site is exported and checked before any is uploaded. The script starts no ingestion job: each object written or
deleted under `docs/` marks the index stale, and within 15 minutes the schedule starts one job if none is running. It
ends with the commands to follow the job, or start one straight away. Then:

```sh
P=/orcasonar/dev
BUCKET=$(aws ssm get-parameter --name $P/ingest-bucket-name --query Parameter.Value --output text)
aws s3 ls "s3://$BUCKET/docs/" --recursive --summarize | tail -2                # the documents and their metadata
KB=$(aws ssm get-parameter --name $P/knowledge-base-id --query Parameter.Value --output text)
DS=$(aws ssm get-parameter --name $P/data-source-id --query Parameter.Value --output text)
aws bedrock-agent start-ingestion-job --knowledge-base-id "$KB" --data-source-id "$DS"   # optional: not waiting
aws bedrock-agent list-ingestion-jobs --knowledge-base-id "$KB" --data-source-id "$DS" \
  --sort-by attribute=STARTED_AT,order=DESCENDING --max-results 1 \
  --query 'ingestionJobSummaries[0].[ingestionJobId, status, statistics]'      # COMPLETE, numberOfDocumentsFailed 0
```

If the job fails, its reasons say why, for example the knowledge base role failing to read the KMS-encrypted
documents:

```sh
aws bedrock-agent get-ingestion-job --knowledge-base-id "$KB" --data-source-id "$DS" \
  --ingestion-job-id <ingestionJobId> --query 'ingestionJob.[status, failureReasons, statistics]'
```

### From each release

Step 4 created the bus `orcasonar-docs-dev` and everything behind it. Creating `OrcaSonarDocsIngest-dev` may start it
once, with no source object: that run fails at Source on `sources/unset.zip`, and nothing is wrong. Two things remain,
in this order.

**1. Run the pipeline once, by hand.** Cloning through the GitHub connection shared with this account was confirmed
on 2026-12-17; this run checks the deployed fetch build and pipeline end to end before any announcement arrives. Start
it as the dispatch function would, on a commit that docs.ccgcm.dev already shows, so the index does not move off the site: here `docs-platform`'s
`main`, once pulled, after `make publish-dev` published it. `RELEASE` `0` marks a run started by hand, which `Ingest`
writes whichever release it wrote before; `TOOLKIT_REF` is the docs-toolkit release the docs site pins, a tag such as `v1.0.0` or a full
commit.

```sh
export AWS_PROFILE=umccr-intelligence-prod-admin AWS_REGION=ap-southeast-2
# As JSON, which the CLI filters after reading every page; as text it filters each page.
F=$(aws lambda list-functions --output json \
  --query "Functions[?contains(FunctionName, 'IngestDispatch')].FunctionName | [0] || ''" | tr -d '"')
CONNECTION=$(aws lambda get-function-configuration --function-name "${F:?no dispatch function}" --output text \
  --query "Environment.Variables.CONNECTION_ARN || ''")
BUILDSPEC=$(aws lambda get-function-configuration --function-name "$F" --output text \
  --query "Environment.Variables.FETCH_BUILDSPEC || ''")
COMMIT=$(git -C ../../docs-platform/main rev-parse HEAD)
# An empty buildspec override would run the repository's own buildspec.yml: ${…:?} stops the command instead.
aws codebuild start-build --project-name orcasonar-docs-fetch-dev --query build.id --output text \
  --source-type-override GITHUB --source-location-override https://github.com/umccr/docs-platform.git \
  --source-version "$COMMIT" --source-auth-override "type=CODECONNECTIONS,resource=${CONNECTION:?no connection}" \
  --buildspec-override "${BUILDSPEC:?no buildspec}" \
  --environment-variables-override name=SLUG,value=platform name=REPO,value=umccr/docs-platform \
  name=COMMIT,value="$COMMIT" name=RELEASE,value=0 name=CONFIG_PATH,value=docs-site.yml \
  name=TOOLKIT_REF,value=<the pinned docs-toolkit release>
aws codebuild batch-get-builds --ids <the build ID> --query 'builds[0].[buildStatus, phases[].[phaseType, phaseStatus]]'
aws codepipeline list-pipeline-executions --pipeline-name OrcaSonarDocsIngest-dev --max-items 1 \
  --query 'pipelineExecutionSummaries[0].[status, pipelineExecutionId]'   # InProgress, then Succeeded
```

The build succeeds and starts a run of `OrcaSonarDocsIngest-dev`; the run's `Ingest` log says
`platform: <n> documents; <m> objects under docs/platform/, <d> to delete`, with few deletions on the commit
`make ingest-dev` uploaded. If the build fails in `DOWNLOAD_SOURCE`, the fetch project's role lacks a connection
permission, or `/github-connections/umccr/arn` no longer names the shared connection: fix that before deploying
frontend-unimelb's forwarding.

**2. Deploy frontend-unimelb's forwarding.** Its docs site pipelines announce each publish on its default bus, and a
rule forwards the announcements to `arn:aws:events:ap-southeast-2:<this account>:event-bus/orcasonar-docs-dev`
through a role allowed `events:PutEvents` on it. Its guide is frontend-unimelb's `docs/docs-deploy.md`. Deployed
before the bus existed, the rule would have had nowhere to deliver: EventBridge retries a failed delivery, then drops
it, and nothing here would know. Then, read-only:

```sh
aws events describe-event-bus --name orcasonar-docs-dev --query Policy --output text   # frontend-unimelb's account only, with the source and detail type
```

After the next publish of an indexed site, the dispatch function's log says what it did with each announcement. In
CloudWatch Logs Insights, on its log group:

```text
fields @timestamp, outcome, slug, release, commit, buildId, reason, error
| filter ispresent(outcome)
| sort @timestamp desc
```

`accepted` names the fetch build it started; `ignored-older-release` and `ignored-not-indexed` are expected for a
publish that published nothing new and for a site OrcaSonar does not index. Then the pipeline's run succeeds, and the
schedule's next job ingests the release.

## Step 6: Connect docs.ccgcm.dev

docs.ccgcm.dev signs readers in with `ccgcm-auth-dev`, and its chat panel calls the API named in its configuration.

### Try it with a token

Sign in on `https://docs.ccgcm.dev/` and open the chat panel.
In the browser's developer console, run `copy(await window.umccrDocsAuth.getIdToken())`. The token is the reader's for
an hour; never paste it anywhere but your terminal.

```sh
API=https://orcasonar.ccgcm.dev/api/v1
read -rs TOKEN   # paste the token; it is not echoed
curl -s "$API/search" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"query":"How do I add a site?","topK":3}'
curl -N "$API/chat" -H "Authorization: Bearer $TOKEN" -H 'Accept: text/event-stream' \
  -H 'Content-Type: application/json' -d '{"query":"How do I add a site?"}'
unset TOKEN
```

`/search` returns passages with titles and `https://docs.ccgcm.dev/…` URLs once the documents are ingested. `/chat`
streams `meta`, then `delta` events, then `citations` and `done`, as [api.md](api.md) describes; until the Claude
model agreements are accepted ([model access](#model-access)), it answers `unavailable`.

### The chat panel

Done for dev on 2026-12-16 (umccr/frontend-unimelb #3): the panel calls `https://orcasonar.ccgcm.dev/api/v1`.

Do this once dev runs from `main`, not from a branch, so that the docs site calls a deployment that later deploys keep.
Until then the panel calls old beta, `https://sonar.dev.umccr.org/api/v1`, so switch it before old beta is deleted.

In `umccr/frontend-unimelb`, set `SONAR_API_URLS[AppStage.DEV]` in `lib/docs/infra/config.ts` to
`https://orcasonar.ccgcm.dev/api/v1`, then deploy the docs hosting stack, which rewrites its `env.js` and Content
Security Policy:

```sh
pnpm cdk deploy DocsDev/DocsHosting --profile umccr-frontend-prod-admin   # in frontend-unimelb
```

Open a page on `https://docs.ccgcm.dev/` signed in, open the chat panel, and ask something the docs answer. The answer
streams in, with its sources linking to docs.ccgcm.dev pages, and a record lands under `records/` in the records
bucket.

## Step 7: prod

Not deployed yet. Prod runs in the same account at `orcasonar.ccgcm.org`, and waits for:

- `ccgcm-auth-prod`, with clients for docs.ccgcm.org and the prod portal;
- a Route 53 zone for `orcasonar.ccgcm.org` in `umccr-dns-prod`, delegated from `ccgcm.org`'s DNS, with a delegation
  role that trusts this account;
- the `umccr-intelligence/orcasonar-prod` unit, which writes `/orcasonar/prod/`;
- budgets apart: the AWS Budgets backstop counts the whole account's Bedrock spend, which both stages share, so each
  stage needs a filter of its own, or one budget for the account; and the account's own budget, in
  infrastructure-unimelb's `root.hcl`, raised to leave room for prod's $50 Bedrock budget.

Then check the [prerequisites](#step-1-prerequisites) and [pre-flight checks](#step-2-pre-flight-checks) with
`/orcasonar/prod/`, add `PROD` to `DEPLOYED_STAGES` in `infrastructure/stage/config.ts`, and merge. Each pipeline
updates itself with a `Prod` stage after `Dev`, which opens with the `PromoteToProd` approval. Approve the stateful
pipeline's first, and the stateless pipeline's once the stateful `Prod` has succeeded. An approval left for 60 minutes
fails its run; `aws codepipeline start-pipeline-execution` starts the pipeline again. The Claude model agreements need
nothing more: they cover the account. `scripts/ingest-docs.sh` knows dev only, so it needs prod added before prod's
documents. Prod's docs ingest pipeline is ready, on the bus `orcasonar-docs-prod`, with links pointed at
`https://docs.ccgcm.org`; it ingests nothing until frontend-unimelb forwards prod's announcements to it, after the
same clone test with `-prod` names.

In prod, the stateful stack's KMS key, buckets and table are retained if the stack is deleted, and the table has
deletion protection.

## Merging the migration

Once only. Until `feat/migrate-umccr-intelligence` merges, the new pipelines build that branch, and the old pipelines,
`UMCCR-OrcaSonarStateful` and `UMCCR-OrcaSonarStateless` in UMCCR's toolchain account, build `main`. Merged as it is,
the branch would have the old pipelines deploy it to UMCCR's accounts, and leave the new ones building a branch that
no longer moves. So a commit on the branch sets `PIPELINE_BRANCH` to `main`: built from the branch, it makes each new
pipeline update itself to build `main`, then restart from `main`. Before the merge, `main` still holds the old code,
whose toolchain stacks aim at UMCCR's toolchain account, so the new pipelines wait at `Build` until the merge.

1. **Stop the old pipelines**, with UMCCR's toolchain account's admin profile (`bastion-admin` here):

   ```sh
   for p in UMCCR-OrcaSonarStateful UMCCR-OrcaSonarStateless; do
     aws codepipeline disable-stage-transition --pipeline-name "$p" --stage-name Build --transition-type Inbound \
       --reason 'OrcaSonar moved to umccr-intelligence-prod' --profile bastion-admin --region ap-southeast-2
   done
   ```

2. **Hold the new pipelines** the same way, in this account:

   ```sh
   for p in OrcaSonarStateful OrcaSonarStateless; do
     aws codepipeline disable-stage-transition --pipeline-name "$p" --stage-name Build --transition-type Inbound \
       --reason 'Waiting for the migration to merge'
   done
   ```

3. **Push the commit that sets `PIPELINE_BRANCH` to `'main'`** in `infrastructure/stage/config.ts`, only once both
   are held. The runs it starts wait before `Build`, so from then on no push to the branch deploys: until the merge, a
   change reaches dev only by hand ([in an emergency](#by-hand-in-an-emergency)). Pushed before the hold, its run would
   move the pipeline to `main` while `main` still holds the old code.

4. **Merge** the pull request.

5. **Release the new pipelines**:

   ```sh
   for p in OrcaSonarStateful OrcaSonarStateless; do
     aws codepipeline enable-stage-transition --pipeline-name "$p" --stage-name Build --transition-type Inbound
   done
   ```

   Each waiting run builds the branch's last commit, updates its pipeline to build `main`, restarts, and deploys the
   merged commit to dev. Then each pipeline's source is `main`, and `/health` reports the merged commit:

   ```sh
   for p in OrcaSonarStateful OrcaSonarStateless; do
     aws codepipeline get-pipeline --name "$p" --query 'pipeline.stages[0].actions[0].configuration.BranchName'
   done
   curl -s https://orcasonar.ccgcm.dev/api/v1/health
   ```

6. **Point the chat panel at dev** ([the chat panel](#the-chat-panel)), before old beta goes.

7. **Delete the old pipelines' toolchain stacks**, `OrcaSonarStatelessStack`, then `OrcaSonarStatefulStack`, in
   UMCCR's toolchain account, by name, with `aws cloudformation delete-stack` and `bastion-admin`. Never with
   `pnpm cdk-stateless destroy` or `pnpm cdk-stateful destroy`: on the merged `main`, those aim at this account. Their
   artifact buckets are retained: empty and delete them too.

8. **Delete old beta**, `UMCCR-OrcaSonarStatelessStack`, then `UMCCR-OrcaSonarStatefulStack`, in UMCCR's dev account,
   with its admin profile (`dev` here), after emptying the stateful stack's buckets.

Old prod, at `sonar.prod.umccr.org`, keeps serving docs.umccr.org until [prod](#step-7-prod) runs here.

## Later deploys

A merge to `main` deploys itself: each pipeline whose files changed runs, and deploys to dev. With no notifications
yet, check that the runs end `Succeeded`:

```sh
for p in OrcaSonarStateful OrcaSonarStateless; do
  aws codepipeline list-pipeline-executions --pipeline-name "$p" --max-items 1 --output text \
    --query 'pipelineExecutionSummaries[0].[status, sourceRevisions[0].revisionId]'
done
curl -s https://orcasonar.ccgcm.dev/api/v1/health   # the merged commit, once the stateless pipeline has run
```

If a run fails, see [a pipeline run failed](runbook.md#a-pipeline-run-failed). A change to both stacks starts both
pipelines at once, and the stateless one can deploy first. If the stateless stack needs what the stateful change adds,
merge the stateful change first.

Changes that need care:

- **The knowledge base or its data source**: some property changes replace the knowledge base, and a replacement starts
  empty. Before merging, check for replacements with `pnpm cdk-stage diff Dev/OrcaSonarStatefulStack`. The scheduler
  starts a job only after a document changes, so afterwards run `make ingest-dev`, or start a job by hand
  ([runbook](runbook.md#the-index-is-stale)).
- **A table index**: CloudFormation moves on without waiting for a new index, so merge the stateful change alone, and
  the stateless change only once the index is `ACTIVE`:
  `aws dynamodb describe-table --table-name OrcaSonarTable-dev --query 'Table.GlobalSecondaryIndexes[].[IndexName,IndexStatus]'`.
- **The guardrail** and **models**: follow the runbook ([guardrail](guardrail.md#change-the-guardrail),
  [models](runbook.md#move-to-another-claude-model)).

### By hand, in an emergency

`pnpm cdk-stage` deploys the same stage stacks from your checkout, without a pipeline, when a pipeline cannot. The
pipeline's next run deploys the branch over it, so push the same change too. `/health` reports your checkout's commit,
with `-dirty` when it has uncommitted changes.

```sh
export AWS_PROFILE=umccr-intelligence-prod-admin AWS_REGION=ap-southeast-2
pnpm cdk-stage list   # Dev/OrcaSonarStatefulStack (Dev-OrcaSonarStatefulStack), and the stateless one
pnpm cdk-stage diff Dev/OrcaSonarStatelessStack
pnpm cdk-stage deploy Dev/OrcaSonarStatelessStack
```

## Verification checklist

Before calling a stage done:

- [ ] Both pipelines' last runs `Succeeded`, from `umccr/orcasonar` at `PIPELINE_BRANCH`, with no `Prod` stage until
      prod is deployed. A push that changes only `docs/` starts neither; one that changes only `app/` starts only
      `OrcaSonarStateless`.
- [ ] `GET /health` answers 200 without a token, with the stage and the deployed commit as `version`; every other
      endpoint under `/api/v1` answers 401 without one.
- [ ] `/schema/swagger-ui/` shows every endpoint in a browser, with no Content-Security-Policy errors in the console,
      and `/schema/openapi.json` answers JSON, to `curl` with and without `-H 'Accept: */*'`.
- [ ] A preflight from the stage's docs or portal host gets `access-control-allow-origin`; one from any other origin,
      such as `https://docs.umccr.org`, does not.
- [ ] A token from any client but the stage's docs and portal clients gets 401.
- [ ] After `make ingest-dev`, documents are under `docs/<slug>/`, and the ingestion job ends with
      `numberOfDocumentsFailed` 0.
- [ ] The hand-started fetch build succeeded, and its `OrcaSonarDocsIngest-dev` run `Succeeded`
      ([from each release](#from-each-release)). Once frontend-unimelb forwards, a publish of an indexed site logs
      `accepted` in the dispatch function, and its run succeeds.
- [ ] `/search` returns passages with titles and `https://docs.ccgcm.dev/…` URLs: the index reads the metadata, and
      the links were rewritten.
- [ ] The chat panel answers with sources, once the Claude model agreements are accepted. Before the first ingestion,
      when retrieval finds no passages, it says the documentation does not cover the question, without a model call.
- [ ] Each exchange writes a record under `records/date=YYYY-MM-DD/`; the logs hold the caller's `sub` and the
      outcome, never the question or the answer.
- [ ] Thumbs up or down on an answer writes under `feedback/`.
- [ ] `/api/v1/audit/exchanges` lists the answer with the reader's email for a member of a group in the stage's
      `AUDIT_GROUP` (`admin` or `devs` in dev, `admin` in prod), and answers `403` to anyone else.
- [ ] The alarms exist and none is in `ALARM`; the prefix is case-sensitive:
      `aws cloudwatch describe-alarms --alarm-name-prefix Dev-OrcaSonarStatelessStack --query 'MetricAlarms[].[AlarmName, StateValue]'`.
- [ ] The spend alarms have no actions until the stage names an alerts topic ([alerts](#alerts)). Once it does,
      `MonthlyBudgetNearlySpentAlarm` reaches the Slack channel as it fires, and returns to `OK` at its next
      evaluation without a post:
      `aws cloudwatch set-alarm-state --alarm-name <its name> --state-value ALARM --state-reason 'Checking alerts'`

## Troubleshooting

| Symptom                                                                                                                 | Likely cause                                                                                                                                                                         | Fix                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| The stateless `Dev` fails: parameter `/orcasonar/dev/...` not found                                                     | the stateful pipeline has not deployed dev yet, or the `orcasonar-dev` unit is not applied                                                                                           | [step 3](#step-3-the-stateful-pipeline), or [the unit](#the-terraform-unit); then retry the stage                            |
| The stateless deploy fails on the API stage: no CloudWatch Logs role set for the account                                | API Gateway's account has no CloudWatch role                                                                                                                                         | apply the `orcasonar-dev` unit                                                                                               |
| The custom domain fails: certificate                                                                                    | the certificate is not issued, not in ap-southeast-2, or does not cover the hostname                                                                                                 | [step 2](#step-2-pre-flight-checks)                                                                                          |
| The alias record fails (`ApiAlias`)                                                                                     | the delegation role does not trust this account, or may not write that record in the zone                                                                                            | check `ApexCcgcmDevRoute53Role` in `umccr-dns-prod`; the failed deploy rolls back                                            |
| The knowledge base fails to create                                                                                      | permissions for the managed vector store and the Sonar key                                                                                                                           | the stack event's reason                                                                                                     |
| A stage stack is in `ROLLBACK_COMPLETE`                                                                                 | its first deploy failed and rolled back; CloudFormation cannot update it                                                                                                             | delete the stack, fix the cause, and run the pipeline again ([runbook](runbook.md#a-pipeline-run-failed))                    |
| A pipeline's `Source` fails                                                                                             | the connection is not `AVAILABLE`, or the AWS Connector app may not read `umccr/orcasonar`                                                                                           | [the GitHub connection](#the-github-connection)                                                                              |
| A push starts no run                                                                                                    | it changed only files the pipeline ignores, or went to a branch other than `PIPELINE_BRANCH`                                                                                         | [the pipelines](#the-pipelines); `aws codepipeline start-pipeline-execution --name <pipeline>` runs one anyway               |
| A pipeline changes back after a toolchain deploy                                                                        | the toolchain stack was deployed from a checkout other than the pushed commit, and `UpdatePipeline` restored the pushed one                                                          | push the change, then let the pipeline update itself                                                                         |
| `make ingest-dev` stops: cannot read `/orcasonar/dev/ingest-bucket-name`                                                | the stateful stack is not deployed, or the profile is another account                                                                                                                | [step 3](#step-3-the-stateful-pipeline); check `AWS_PROFILE`                                                                 |
| `make ingest-dev` stops: uploading would delete more than half of a site's documents                                    | a site was restructured, or exported from the wrong checkout                                                                                                                         | check the checkout; for a restructure, `ALLOW_MASS_DELETE=1`                                                                 |
| `/chat` answers `unavailable`, with `AccessDeniedException` in the logs                                                 | model access, or the budget action attached `BudgetDenyPolicy` to the chat role                                                                                                      | step 1; the [runbook](runbook.md#spend-went-over-a-limit)                                                                    |
| `/chat` answers `unavailable`; the log's `detail` says "explicit deny in a service control policy"                      | the organisation's region policy refuses ap-southeast-4, where the `au.` profile sends some answers                                                                                  | [the region policy](#the-organisations-region-policy): an organisation administrator adds the exception                      |
| `/chat` answers `unavailable`; the log's `detail` says "not authorized to perform the required AWS Marketplace actions" | the account has not accepted the agreement of the model the chat function answers with, which may not be the one accepted                                                            | [model access](#model-access): check the function's `ANSWER_MODEL_ID`, and an account administrator accepts that model, once |
| The browser blocks the chat with a CORS error                                                                           | the page's host is not in `DOCS_ORIGINS` or `PORTAL_ORIGINS` for the stage                                                                                                           | `infrastructure/stage/config.ts`, in step with frontend-unimelb's `SONAR_API_URLS`                                           |
| Every call gets 401 with a fresh token                                                                                  | the token was issued to a client the authorizer does not allow, or by another pool                                                                                                   | sign in on the stage's docs or portal host; the authorizer's log says why ([runbook](runbook.md#an-alarm-fired))             |
| 403 from every call                                                                                                     | WAF blocked the address: the rate limit or a managed rule                                                                                                                            | the web ACL's sampled requests in the console                                                                                |
| `/audit/…` answers 403 to someone who should read it                                                                    | their token carries none of the stage's `AUDIT_GROUP`                                                                                                                                | the [runbook](runbook.md#read-the-audit-log)                                                                                 |
| Documents are uploaded but never searchable                                                                             | the ingestion scheduler is not running, or the job failed                                                                                                                            | the [runbook](runbook.md#the-index-is-stale)                                                                                 |
| A site was published, and the dispatch function logged nothing                                                          | frontend-unimelb's forwarding rule is not deployed, its role may not put events on the bus, or the event's account, source or detail type differ, which the bus's policy refuses     | the rule's `FailedInvocations` in frontend-unimelb's account; `aws events describe-event-bus --name orcasonar-docs-dev` here |
| The dispatch function logs `rejected-invalid`; `DocsAnnouncementsRejectedAlarm`                                         | the announcement does not match the contract, is for another stage, or names a listed site with another repository                                                                   | its `reason`; [the docs ingest pipeline](#the-docs-ingest-pipeline) has the contract, which frontend-unimelb must follow     |
| The dispatch function logs `ignored-not-indexed`                                                                        | the site is not in `INDEXED_SITES`                                                                                                                                                   | expected for a site OrcaSonar does not index; to index it, [add it](#the-docs-ingest-pipeline)                               |
| Every release of a site logs `ignored-older-release`                                                                    | the table holds a higher release than the docs site's, as when the site's releases started again                                                                                     | the [runbook](runbook.md#a-docs-ingest-run-failed)                                                                           |
| The fetch build fails in `DOWNLOAD_SOURCE`                                                                              | CodeBuild cannot clone through the shared connection, or the AWS Connector app may not read the site's repository                                                                    | [from each release](#from-each-release); [the GitHub connection](#the-github-connection)                                     |
| A docs ingest run fails                                                                                                 | `Export`: the toolkit release is not a tag or full commit, or is older than `v1.0.0`, or the export has no documents; `Ingest`: it would delete more than half of a site's documents | the [runbook](runbook.md#a-docs-ingest-run-failed)                                                                           |

## Teardown

Only to remove a deployment. In prod, the stateful stack retains the key, the buckets and the table, which also has
deletion protection; remove those by hand only after a deliberate decision.

1. **The pipelines** first, or the next push deploys the stage stacks again. Deleting a pipeline leaves the stage
   stacks it deployed.

   ```sh
   pnpm cdk-stateless destroy OrcaSonarStatelessStack
   pnpm cdk-stateful destroy OrcaSonarStatefulStack
   ```

   Each pipeline's artifact bucket is retained, named after its toolchain stack in lower case
   (`aws s3 ls | grep -i 'orcasonarstate.*artifact'`): empty it, every object version included, and delete it.

2. **The stage stacks**, the stateless stack first, because it uses the stateful stack's resources:

   ```sh
   pnpm cdk-stage destroy 'Dev/*'   # the stateless stack, then the stateful one
   ```

   Outside prod, the stateful stack deletes its buckets, so empty them first, every object version included:
   CloudFormation cannot delete a bucket that holds objects. The KMS key is scheduled for deletion, and its alias
   removed. The custom resource deletes the API's alias record from `ccgcm.dev`.

3. **The Terraform unit**: `../../tg destroy` in `orcasonar-dev`. It also removes API Gateway's CloudWatch role, which
   every API in the account logs through: if prod runs, first move that role to a unit of its own (see
   `umccr-intelligence/README.md`).

4. **The docs side**: point `SONAR_API_URLS` elsewhere in frontend-unimelb, or its chat panel reports that it cannot
   answer, and remove its rule that forwards announcements to `orcasonar-docs-<stage>`, ideally before step 2.
   The docs ingest pipeline's source bucket and artifact bucket are retained with the stateless stack's deletion:
   empty them, every object version included, and delete them.

The old deployment in the UMCCR accounts is retired separately, by stack name, never with these commands, which aim at
`umccr-intelligence-prod`.
