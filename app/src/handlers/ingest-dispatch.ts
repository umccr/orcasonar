import { CodeBuildClient } from '@aws-sdk/client-codebuild';
import type { EventBridgeEvent } from 'aws-lambda';
import { CodeBuildFetchStarter } from '../aws/codebuild';
import { documentClient } from '../aws/deps';
import { DynamoReleaseGuard } from '../aws/dynamodb';
import { log } from '../lib/log';
import { dispatchAnnouncement } from '../services/docs-ingest';
import type { DispatchConfig, DispatchOutcome } from '../services/docs-ingest';

/**
 * A setting the function cannot work without. Missing, the function fails as it starts, on every invocation, and starts
 * nothing: an empty buildspec, for one, would run the repository's own `buildspec.yml` with the fetch build's role.
 */
const required = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set: the dispatch function starts nothing without it`);
  }
  return value;
};

const config: DispatchConfig = {
  stage: required('STAGE'),
  publisherAccount: required('PUBLISHER_ACCOUNT'),
  sites: JSON.parse(required('INDEXED_SITES')) as Record<string, string>,
};
const guard = new DynamoReleaseGuard(documentClient(), required('TABLE_NAME'));
const fetch = new CodeBuildFetchStarter(new CodeBuildClient({}), {
  projectName: required('FETCH_PROJECT_NAME'),
  connectionArn: required('CONNECTION_ARN'),
  buildspec: required('FETCH_BUILDSPEC'),
});

/**
 * A docs site release announced by umccr/frontend-unimelb: start the docs ingest pipeline on it, when OrcaSonar
 * indexes the site and no newer release of it was accepted (`../services/docs-ingest.ts`).
 */
export const handler = async (event: EventBridgeEvent<string, unknown>): Promise<DispatchOutcome> =>
  dispatchAnnouncement(event, config, { guard, fetch, log });
