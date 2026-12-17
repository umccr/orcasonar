import { CodeBuildClient, StartBuildCommand } from '@aws-sdk/client-codebuild';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import type { DocsRelease } from '../services/docs-ingest';
import { CodeBuildFetchStarter, FETCH_VARIABLES } from './codebuild';
import { DynamoReleaseGuard } from './dynamodb';

const RELEASE: DocsRelease = {
  slug: 'platform',
  repository: 'umccr/docs-platform',
  commit: 'a'.repeat(40),
  release: 12,
  toolkitRef: 'v1.0.0',
  configPath: 'docs-site.yml',
};

describe('DynamoReleaseGuard', () => {
  const dynamodb = mockClient(DynamoDBDocumentClient);
  beforeEach(() => dynamodb.reset());

  const guard = () =>
    new DynamoReleaseGuard(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'table');

  test('records the release as the site’s newest, unless a newer one is recorded', async () => {
    dynamodb.on(UpdateCommand).resolves({});
    expect(await guard().accept(RELEASE)).toBe(true);
    const input = dynamodb.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(input).toMatchObject({
      TableName: 'table',
      Key: { pk: 'ingest', sk: 'release#platform' },
      UpdateExpression: 'SET #release = :release, #commit = :commit, #at = :at',
      // The same release again passes: a retried start of an accepted release.
      ConditionExpression: 'attribute_not_exists(#release) OR #release <= :release',
      ExpressionAttributeNames: { '#release': 'release', '#commit': 'commit', '#at': 'at' },
      ExpressionAttributeValues: { ':release': 12, ':commit': 'a'.repeat(40) },
    });
    // Kept without expiry: an older release must never pass once its record expired.
    expect(JSON.stringify(input)).not.toContain('expiresAt');
  });

  test('answers false for an older release', async () => {
    dynamodb.on(UpdateCommand).rejects(
      Object.assign(new Error('The conditional request failed'), {
        name: 'ConditionalCheckFailedException',
      })
    );
    expect(await guard().accept(RELEASE)).toBe(false);
  });

  test('throws any other error', async () => {
    dynamodb.on(UpdateCommand).rejects(new Error('throttled'));
    await expect(guard().accept(RELEASE)).rejects.toThrow('throttled');
  });
});

describe('CodeBuildFetchStarter', () => {
  const codebuild = mockClient(CodeBuildClient);
  beforeEach(() => codebuild.reset());

  const starter = () =>
    new CodeBuildFetchStarter(new CodeBuildClient({}), {
      projectName: 'orcasonar-docs-fetch-dev',
      connectionArn: 'arn:aws:codeconnections:ap-southeast-2:1:connection/c',
      buildspec: '{"version":"0.2"}',
    });

  test('clones the release’s commit through the connection, with its own buildspec and the release’s variables', async () => {
    codebuild.on(StartBuildCommand).resolves({ build: { id: 'orcasonar-docs-fetch-dev:1' } });
    expect(await starter().start(RELEASE, 'event-1')).toBe('orcasonar-docs-fetch-dev:1');
    expect(codebuild.commandCalls(StartBuildCommand)[0]!.args[0].input).toEqual({
      projectName: 'orcasonar-docs-fetch-dev',
      sourceTypeOverride: 'GITHUB',
      sourceLocationOverride: 'https://github.com/umccr/docs-platform.git',
      sourceVersion: 'a'.repeat(40),
      sourceAuthOverride: {
        type: 'CODECONNECTIONS',
        resource: 'arn:aws:codeconnections:ap-southeast-2:1:connection/c',
      },
      buildspecOverride: '{"version":"0.2"}',
      environmentVariablesOverride: [
        { name: 'SLUG', value: 'platform', type: 'PLAINTEXT' },
        { name: 'REPO', value: 'umccr/docs-platform', type: 'PLAINTEXT' },
        { name: 'COMMIT', value: 'a'.repeat(40), type: 'PLAINTEXT' },
        { name: 'RELEASE', value: '12', type: 'PLAINTEXT' },
        { name: 'CONFIG_PATH', value: 'docs-site.yml', type: 'PLAINTEXT' },
        { name: 'TOOLKIT_REF', value: 'v1.0.0', type: 'PLAINTEXT' },
      ],
      idempotencyToken: 'event-1',
    });
  });

  test.each(['', '  '])(
    "refuses an empty buildspec (%p), which would run the repository's own",
    (buildspec) => {
      expect(
        () =>
          new CodeBuildFetchStarter(new CodeBuildClient({}), {
            projectName: 'orcasonar-docs-fetch-dev',
            connectionArn: 'arn:aws:codeconnections:ap-southeast-2:1:connection/c',
            buildspec,
          })
      ).toThrow("No fetch buildspec: CodeBuild would run the repository's own buildspec.yml");
    }
  );

  test('passes every variable the fetch build reads, and keeps the token within CodeBuild’s 64 characters', async () => {
    codebuild.on(StartBuildCommand).resolves({});
    expect(await starter().start(RELEASE, 'x'.repeat(100))).toBe('unknown');
    const input = codebuild.commandCalls(StartBuildCommand)[0]!.args[0].input;
    expect(input.environmentVariablesOverride?.map((variable) => variable.name)).toEqual([
      ...FETCH_VARIABLES,
    ]);
    expect(input.idempotencyToken).toBe('x'.repeat(64));
  });
});
