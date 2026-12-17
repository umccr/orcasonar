import { RemovalPolicy } from 'aws-cdk-lib';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { platformParameters } from '../shared/platform';
import { DEPLOYMENT_STAGE_IDS, type DeploymentStage } from '../toolchain/deployment-pipeline';
import { OrcaSonarStatefulStackProps } from './stateful-stack';
import { OrcaSonarStatelessStackProps } from './stateless-stack';

/**
 * The stages OrcaSonar runs in, both in `umccr-intelligence-prod`: dev at `orcasonar.ccgcm.dev`, and prod at
 * `orcasonar.ccgcm.org`.
 */
export type OrcaSonarStage = 'DEV' | 'PROD';

/** Each stage's slug, in its SSM parameters, key alias, metric namespace, other resource names and `/health`. */
export const STAGE_SLUG: Record<OrcaSonarStage, DeploymentStage> = { DEV: 'dev', PROD: 'prod' };

/**
 * The stages deployed today. Prod is configured, but waits for `orcasonar.ccgcm.org`'s DNS zone and the
 * `ccgcm-auth-prod` pool; adding it here is what creates its stacks in the `stage` deploy mode.
 */
export const DEPLOYED_STAGES: readonly OrcaSonarStage[] = ['DEV'];

/**
 * The branch the pipelines build: only a push to `main` deploys. The pipelines built the migration's branch until this
 * commit; it reaches them while they are held at `Build`, and they move themselves to `main` once the migration merges
 * and they are released (docs/deploy.md, "Merging the migration").
 */
export const PIPELINE_BRANCH: string = 'main';

/**
 * Whether a failed pipeline run posts to Slack. Off until the account has an AWS Chatbot channel for build alerts, named
 * by `/chatbot_arn/slack/alerts-build`; until then, check the pipelines after each push.
 */
export const PIPELINE_NOTIFICATIONS = false;

/** The stages the pipelines deploy: the deployed stages, so prod's stage and its approval come with prod. */
export const PIPELINE_STAGES: readonly DeploymentStage[] = DEPLOYED_STAGES.map(
  (stage) => STAGE_SLUG[stage]
);

/** The stage stacks' construct IDs, the same deployed by the pipelines and by hand (`Dev/<ID>`). */
export const STATEFUL_STACK_ID = 'OrcaSonarStatefulStack';
export const STATELESS_STACK_ID = 'OrcaSonarStatelessStack';

/**
 * A stage stack's CloudFormation name, such as `Dev-OrcaSonarStatefulStack`: both stages share one account, so the
 * names carry the stage, as its pipeline stage ID (`Dev`, `Prod`), like umccr/frontend-unimelb's `Dev-DocsHosting`.
 * Fixed once deployed: renaming the stateful stack creates a new, empty knowledge base and new buckets.
 */
export const stageStackName = (stage: OrcaSonarStage, stackId: string): string =>
  `${DEPLOYMENT_STAGE_IDS[STAGE_SLUG[stage]]}-${stackId}`;

/**
 * The docs hosts whose chat panel calls the API. Keep in step with `SONAR_API_URLS` in umccr/frontend-unimelb's
 * `lib/docs/infra/config.ts`, which names this API for each docs stage.
 */
export const DOCS_ORIGINS: Record<OrcaSonarStage, string[]> = {
  DEV: ['https://docs.ccgcm.dev'],
  PROD: ['https://docs.ccgcm.org'],
};

/**
 * The docs sites OrcaSonar indexes, by slug, with the GitHub repository each comes from: opt-in, so a site published on
 * the docs site reaches what OrcaSonar can quote only once it is listed here. The slugs are those of
 * umccr/frontend-unimelb's `lib/docs/infra/sites.ts`, and the list is `scripts/ingest-docs.sh`'s (`site_source` and
 * the default `SITES`), which a test checks. The docs ingest pipeline ignores an announced release of any other site,
 * and refuses one whose repository differs from this list's.
 */
export const INDEXED_SITES: Readonly<Record<string, string>> = {
  platform: 'umccr/docs-platform',
  'management-knowledgebase': 'umccr/management-knowledgebase',
  orcasonar: 'umccr/orcasonar',
};

/**
 * Each stage's docs site, which serves the same paths as docs.umccr.org: the docs ingest pipeline points an export's
 * links there, as `make ingest-dev` does, so a citation opens the page the reader can sign in to.
 */
export const DOCS_SITE_ORIGIN: Record<OrcaSonarStage, string> = {
  DEV: 'https://docs.ccgcm.dev',
  PROD: 'https://docs.ccgcm.org',
};

/**
 * `umccr-frontend-prod`, whose `DocsSites` pipeline (umccr/frontend-unimelb) announces each release it publishes. The
 * only account the docs ingest pipeline's event bus accepts announcements from.
 */
export const DOCS_PUBLISHER_ACCOUNT = '062700129539';

/**
 * The portal's hosts, whose apps call the API, as the OrcaSonar Console will once it moves there. A portal app run on a
 * developer's machine calls the API through its dev server's proxy, so it needs no origin here.
 */
export const PORTAL_ORIGINS: Record<OrcaSonarStage, string[]> = {
  DEV: ['https://portal.ccgcm.dev'],
  PROD: ['https://portal.ccgcm.org'],
};

/**
 * The app clients whose ID tokens the authorizer accepts, by their names under `/orcasonar/<stage>/cognito/client_ids/`
 * (`../shared/platform.ts`): the docs site's chat panel (`ccgcm-docs-<stage>`) and the portal's apps
 * (`ccgcm-portal-<stage>`, whose dev client also serves apps run on `localhost:3000`). Machine callers wait for caps of
 * their own.
 */
export const ALLOWED_CLIENTS: Record<OrcaSonarStage, string[]> = {
  DEV: ['docs', 'portal'],
  PROD: ['docs', 'portal'],
};

/**
 * Claude through the Australian cross-Region inference profiles, which run in Sydney and Melbourne only: Claude Haiku
 * 5.5 answers, and Claude Sonnet 5.5 is allowed as the step up. Confirm the exact profile IDs in each account with
 * `aws bedrock list-inference-profiles`, and that each model's agreement is accepted, before the first deploy.
 */
export const ANSWER_MODEL_ID = 'au.anthropic.claude-haiku-5-5';
export const ALLOWED_MODEL_IDS = [ANSWER_MODEL_ID, 'au.anthropic.claude-sonnet-5-5'];
export const MODEL_REGIONS = ['ap-southeast-2', 'ap-southeast-4'];

/**
 * $50 a month in prod; dev is for testing and gets less. The team is warned once the month's spend reaches
 * `MONTHLY_WARNING_SHARE` of it, and the AWS Budgets backstop stops answers once it is all spent. The backstop counts
 * the whole account's Bedrock spend, which both stages share: separate the stages' budgets before prod deploys.
 */
const MONTHLY_BUDGET_USD: Record<OrcaSonarStage, number> = { DEV: 10, PROD: 50 };
const MONTHLY_WARNING_SHARE = 0.95;

/**
 * What one reader is expected to spend in a day, about 50 answers. Use varies by reader and by day, so going over it
 * only warns the team; it never stops the reader.
 */
const CALLER_DAILY_USD = 1;

/**
 * API Gateway access logs need the account's API Gateway CloudWatch role, which umccr/infrastructure-unimelb's
 * `umccr-intelligence/orcasonar-dev` unit sets for the whole account, prod included. Without the role, the deploy fails, so check with
 * `aws apigateway get-account --query cloudwatchRoleArn` before the first deploy.
 */
const ACCESS_LOGS: Record<OrcaSonarStage, boolean> = { DEV: true, PROD: true };

/**
 * Who hears the AWS Budgets backstop's notices by email (the stateless stack's `BudgetTopicArn` output): a team address
 * rather than a person's, since this file is in the repository. Each address confirms its subscription once. For Slack
 * instead, add that topic to the stage's AWS Chatbot channel configuration; see docs/deploy.md.
 */
const ALERT_EMAILS: Record<OrcaSonarStage, string[]> = { DEV: [], PROD: [] };

/**
 * The SNS topic that AWS Chatbot posts to the stage's alerts Slack channel (`alert-dev`, `alert-prod`): the spend
 * alarms publish to it, as they fire. umccr/infrastructure-unimelb's `umccr-intelligence/alerts` unit will create the
 * topics, as `AwsChatBotTopic-alert-<stage>`; until a stage names one here, its alarms notify no one.
 */
const ALERTS_TOPIC_NAMES: Record<OrcaSonarStage, string | undefined> = {
  DEV: undefined,
  PROD: undefined,
};

/**
 * Who may read the audit log, everyone's questions with their emails: the Cognito groups whose members may, comma-
 * separated, or `*` for every reader with a token the authorizer accepts. The pool's pre-token Lambda sets the groups
 * from umccr/infrastructure-unimelb's `auth-master-users-and-groups.hcl`. Dev is for the platform's administrators and
 * developers for now; prod for its administrators.
 */
const AUDIT_GROUP: Record<OrcaSonarStage, string> = { DEV: 'admin,devs', PROD: 'admin' };

export const getOrcaSonarStatefulStackProps = (
  stage: OrcaSonarStage
): OrcaSonarStatefulStackProps => {
  const isProd = stage === 'PROD';
  return {
    stageSlug: STAGE_SLUG[stage],
    // Prod keeps its data on update and delete, but not after a failed first create, where a kept resource would be
    // an orphan, and the fixed table name and key alias would block the retry.
    removalPolicy: isProd ? RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE : RemovalPolicy.DESTROY,
    deletionProtection: isProd,
  };
};

export const getOrcaSonarStatelessStackProps = (
  stage: OrcaSonarStage
): OrcaSonarStatelessStackProps => ({
  stageSlug: STAGE_SLUG[stage],
  corsAllowOrigins: [...DOCS_ORIGINS[stage], ...PORTAL_ORIGINS[stage]],
  allowedClientIdParameters: ALLOWED_CLIENTS[stage].map(
    platformParameters(STAGE_SLUG[stage]).clientId
  ),
  answerModelId: ANSWER_MODEL_ID,
  allowedModelIds: ALLOWED_MODEL_IDS,
  modelRegions: MODEL_REGIONS,
  budget: {
    monthlyUsd: MONTHLY_BUDGET_USD[stage],
    monthlyWarningShare: MONTHLY_WARNING_SHARE,
    callerDailyUsd: CALLER_DAILY_USD,
  },
  accessLogs: ACCESS_LOGS[stage],
  logRetention: stage === 'PROD' ? RetentionDays.THREE_MONTHS : RetentionDays.ONE_MONTH,
  alertEmails: ALERT_EMAILS[stage],
  alertsTopicName: ALERTS_TOPIC_NAMES[stage],
  auditGroup: AUDIT_GROUP[stage],
  docsIngest: {
    sites: INDEXED_SITES,
    siteOrigin: DOCS_SITE_ORIGIN[stage],
    publisherAccount: DOCS_PUBLISHER_ACCOUNT,
  },
});
