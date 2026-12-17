import * as path from 'path';

export const REPO_ROOT = path.join(__dirname, '..', '..');
export const APP_ROOT = path.join(REPO_ROOT, 'app');

/** This repository, which the pipelines build and the stacks' `umccr-org:Source` tag names. */
export const REPOSITORY = 'umccr/orcasonar';

/** Every API path lives under this base path, so `/api/v2` can sit beside it later. */
export const API_BASE_PATH = 'api/v1';

/**
 * Where documents go in the ingest bucket: `docs/<slug>/<path>.md`, each with `<path>.md.metadata.json` beside it, as
 * docs-toolkit's `export-kb` writes them. The docs ingest pipeline writes each published release
 * (`./docs-ingest.ts`), and `make ingest-dev` uploads from local checkouts.
 */
export const DOCS_PREFIX = 'docs/';

/**
 * SSM parameters OrcaSonar writes in a stage, under `/orcasonar/<stage>/` beside the platform's
 * (`../shared/platform.ts`). The stateful stack writes all but `apiUrl`, which the stateless stack writes; the
 * stateless stack reads the rest, and `make ingest-dev` reads the ingest bucket's name and the knowledge base's IDs.
 */
export const ssmParameters = (stageSlug: string) => {
  const prefix = `/orcasonar/${stageSlug}`;
  return {
    ingestBucketName: `${prefix}/ingest-bucket-name`,
    apiUrl: `${prefix}/api-url`,
    keyArn: `${prefix}/key-arn`,
    tableName: `${prefix}/table-name`,
    recordsBucketName: `${prefix}/records-bucket-name`,
    knowledgeBaseId: `${prefix}/knowledge-base-id`,
    dataSourceId: `${prefix}/data-source-id`,
    guardrailId: `${prefix}/guardrail-id`,
    guardrailVersion: `${prefix}/guardrail-version`,
  };
};

export type OrcaSonarParameters = ReturnType<typeof ssmParameters>;

/** The Sonar key's alias in a stage, such as `alias/orcasonar-dev`: both stages share an account. */
export const keyAlias = (stageSlug: string): string => `alias/orcasonar-${stageSlug}`;

/**
 * The namespace of the metrics the stateless stack counts from the functions' logs, such as `OrcaSonar/dev`. The
 * metric filters publish without dimensions, so two stages in one namespace would add into the same metrics, and each
 * stage's alarms would fire on the other's failures.
 */
export const metricNamespace = (stageSlug: string): string => `OrcaSonar/${stageSlug}`;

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
