import * as path from 'path';

export const REPO_ROOT = path.join(__dirname, '..', '..');
export const APP_ROOT = path.join(REPO_ROOT, 'app');

/** The API's custom domain is `sonar.<stage zone>`: `sonar.dev.umccr.org`, `sonar.stg.umccr.org`, `sonar.prod.umccr.org`. */
export const API_DOMAIN_PREFIX = 'sonar';

/** Every API path lives under this base path, so `/api/v2` can sit beside it later. */
export const API_BASE_PATH = 'api/v1';

/** Where the docs platform writes documents in the ingest bucket: `docs/<slug>/<path>.md` and their metadata files. */
export const DOCS_PREFIX = 'docs/';

/**
 * The docs platform's publish role in each stage account (`umccr/docs-platform`, `infrastructure/config.ts`). The
 * ingest bucket and the key grant it access by name. Policies match it with an `aws:PrincipalArn` condition on the
 * account principal, so this stack deploys whether or not the role exists yet.
 */
export const DOCS_PUBLISHER_ROLE_PATH = '/docs/';
export const DOCS_PUBLISHER_ROLE_NAME = 'docs-publisher';

/** SSM parameters OrcaSonar writes. The first two are read by the docs platform; the rest by the stateless stack. */
export const SSM_PARAMETERS = {
  ingestBucketName: '/orcasonar/ingest-bucket-name',
  apiUrl: '/orcasonar/api-url',
  keyArn: '/orcasonar/key-arn',
  tableName: '/orcasonar/table-name',
  recordsBucketName: '/orcasonar/records-bucket-name',
  knowledgeBaseId: '/orcasonar/knowledge-base-id',
  dataSourceId: '/orcasonar/data-source-id',
  guardrailId: '/orcasonar/guardrail-id',
  guardrailVersion: '/orcasonar/guardrail-version',
} as const;

/**
 * The account's SNS topic that AWS Chatbot posts to the alerts Slack channel: `alerts-dev` in dev, `alerts-prod` in
 * prod. It was made by hand and is shared with OrcaBus, so the stack only names it as an alarm action and never sets
 * its policy: the default one lets the account's alarms publish.
 */
export const ALERTS_CHANNEL_TOPIC_NAME = 'AwsChatBotTopic-alerts';

/** The docs platform's public Cognito client, written by `umccr/infrastructure` `cognito_aai/app_docs.tf`. */
export const DOCS_APP_CLIENT_ID_PARAMETER = '/cognito/docs-app/app-client-id';

/**
 * The Sonar table's index of the audit log by time: `auditPk`, the same on every audit item, and `at`. Keep in step
 * with `AUDIT_INDEX` in `app/src/aws/dynamodb.ts`.
 */
export const AUDIT_INDEX = 'audit-by-time';

/**
 * The Sonar table's index of each caller's exchanges by time, for their own history: `callerId` and `at`. Keep in
 * step with `AUDIT_CALLER_INDEX` in `app/src/aws/dynamodb.ts`.
 */
export const AUDIT_CALLER_INDEX = 'audit-by-caller';

/**
 * What the index by caller holds besides the keys: what a reader's list of conversations needs, and none of the
 * answers. Keep in step with `toCallerExchange` in `app/src/aws/dynamodb.ts`.
 */
export const AUDIT_CALLER_ATTRIBUTES = ['conversationId', 'question', 'outcome'];

/** Questions, answers and feedback are kept this long, for evaluation, then deleted. */
export const RECORD_RETENTION_DAYS = 30;
