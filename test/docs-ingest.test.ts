import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { STAGE_ENVIRONMENTS } from '../infrastructure/environments';
import {
  DOCS_ORIGINS,
  DOCS_PUBLISHER_ACCOUNT,
  DOCS_SITE_ORIGIN,
  getOrcaSonarStatelessStackProps,
  INDEXED_SITES,
  OrcaSonarStage,
} from '../infrastructure/stage/config';
import { REPO_ROOT } from '../infrastructure/stage/constants';
import {
  DOCS_INGEST_PIPELINE_VARIABLES,
  DOCS_PUBLISHED_DETAIL_TYPE,
  DOCS_PUBLISHED_SOURCE,
  docsBusName,
  docsExportProjectName,
  docsFetchProjectName,
  docsIngestPipelineName,
  docsIngestProjectName,
  EXPORT_COMMAND,
  fetchBuildSpec,
  INGEST_COMMAND,
  INSTALL_TOOLKIT_RELEASE,
  REFUSE_ESCAPING_SYMLINKS,
  REFUSE_UNPINNED_TOOLKIT_REF,
} from '../infrastructure/stage/docs-ingest';
import { OrcaSonarStatelessStack } from '../infrastructure/stage/stateless-stack';

type Resource = { Type: string; Properties: Record<string, unknown> };
type Statement = {
  Action: string | string[];
  Resource: unknown;
  Condition?: unknown;
  Effect: string;
  Principal?: unknown;
};

const statelessStack = (stage: OrcaSonarStage, overrides: object = {}) =>
  new OrcaSonarStatelessStack(new App(), `${stage}Stateless`, {
    env: STAGE_ENVIRONMENTS[stage === 'DEV' ? 'dev' : 'prod'],
    ...getOrcaSonarStatelessStackProps(stage),
    ...overrides,
  });

const INGEST_SCRIPT = readFileSync(join(REPO_ROOT, 'scripts', 'ingest-docs.sh'), 'utf8');

describe('indexed sites', () => {
  // `make ingest-dev` and the pipeline index the same sites, from the same repositories.
  test("are scripts/ingest-docs.sh's sites, from the same repositories", () => {
    const sources = Object.fromEntries(
      [...INGEST_SCRIPT.matchAll(/^ {4}([a-z0-9-]+)\)\n[^\n]*REPOSITORY=(\S+)/gm)].map(
        ([, slug, repository]) => [slug, repository]
      )
    );
    expect(sources).toEqual(INDEXED_SITES);
    const defaults = /SITES="\$\{SITES:-([^}]+)\}"/.exec(INGEST_SCRIPT)?.[1];
    expect(defaults?.split(' ').sort()).toEqual(Object.keys(INDEXED_SITES).sort());
  });

  test("point links at the stage's docs site, the one that calls the API, as make ingest-dev does for dev", () => {
    expect(INGEST_SCRIPT).toContain(`SITE_ORIGIN=${DOCS_SITE_ORIGIN.DEV}\n`);
    for (const stage of ['DEV', 'PROD'] as const) {
      expect(DOCS_ORIGINS[stage]).toContain(DOCS_SITE_ORIGIN[stage]);
    }
  });

  test('refuses a site outside the umccr organisation, which the connection cannot clone', () => {
    const props = getOrcaSonarStatelessStackProps('DEV');
    expect(() =>
      statelessStack('DEV', {
        docsIngest: { ...props.docsIngest, sites: { other: 'someone/docs' } },
      })
    ).toThrow('Indexed site other is someone/docs, outside the umccr organisation');
  });
});

describe('docs ingest pipeline', () => {
  const template = Template.fromStack(statelessStack('DEV'));
  const resources = template.toJSON().Resources as Record<string, Resource>;
  const ofType = (type: string) =>
    Object.entries(resources).filter(([, resource]) => resource.Type === type);
  const one = (type: string, match: (properties: Record<string, unknown>) => boolean) => {
    const found = ofType(type).filter(([, resource]) => match(resource.Properties));
    expect(found).toHaveLength(1);
    return found[0]!;
  };
  /** The statements of the policies attached to a role. */
  const statementsOf = (roleId: string): Statement[] =>
    ofType('AWS::IAM::Policy')
      .filter(([, policy]) =>
        (policy.Properties.Roles as unknown[]).some(
          (role) => (role as { Ref?: string }).Ref === roleId
        )
      )
      .flatMap(
        ([, policy]) => (policy.Properties.PolicyDocument as { Statement: Statement[] }).Statement
      );
  const roleOf = (resource: Resource, property = 'Role') =>
    (resource.Properties[property] as { 'Fn::GetAtt': [string, string] })['Fn::GetAtt'][0];

  const [dispatchId, dispatch] = one('AWS::Lambda::Function', (properties) =>
    JSON.stringify(properties).includes('FETCH_BUILDSPEC')
  );
  const environment = (dispatch.Properties.Environment as { Variables: Record<string, unknown> })
    .Variables;
  const [fetchId, fetchProject] = one(
    'AWS::CodeBuild::Project',
    (properties) => properties.Name === docsFetchProjectName('dev')
  );
  const [pipelineId, pipeline] = one(
    'AWS::CodePipeline::Pipeline',
    (properties) => properties.Name === docsIngestPipelineName('dev')
  );
  const [keyId] = one('AWS::KMS::Key', (properties) =>
    String(properties.Description).startsWith('OrcaSonar docs ingest (dev)')
  );
  const docsKeyArn = { 'Fn::GetAtt': [keyId, 'Arn'] };
  const usesKey = (statement: Statement) =>
    [statement.Action].flat().some((action) => action.startsWith('kms:'));
  const tableStatements = (parameter: (name: string) => string) => [
    {
      Effect: 'Allow',
      Action: 'dynamodb:UpdateItem',
      Resource: {
        'Fn::Join': [
          '',
          [
            'arn:',
            { Ref: 'AWS::Partition' },
            `:dynamodb:ap-southeast-2:${STAGE_ENVIRONMENTS.dev.account}:table/`,
            { Ref: parameter('tablename') },
          ],
        ],
      },
      Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['ingest'] } },
    },
    {
      Effect: 'Allow',
      Action: ['kms:Decrypt', 'kms:Encrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*'],
      Resource: { Ref: parameter('keyarn') },
      Condition: { StringEquals: { 'kms:ViaService': 'dynamodb.ap-southeast-2.amazonaws.com' } },
    },
  ];
  const parameters = Object.keys(template.toJSON().Parameters as Record<string, unknown>);
  const parameter = (name: string) =>
    parameters.find((id) => id.startsWith(`SsmParameterValueorcasonardev${name}`))!;

  // umccr/frontend-unimelb's forwarding rule names this ARN.
  test('receives announcements on orcasonar-docs-dev, at the ARN the frontend sends to', () => {
    const [busId] = one(
      'AWS::Events::EventBus',
      (properties) => properties.Name === docsBusName('dev')
    );
    const { account, region } = STAGE_ENVIRONMENTS.dev;
    expect(`arn:aws:events:${region}:${account}:event-bus/${docsBusName('dev')}`).toBe(
      'arn:aws:events:ap-southeast-2:782894464535:event-bus/orcasonar-docs-dev'
    );
    template.hasResourceProperties('AWS::Events::EventBusPolicy', {
      EventBusName: { Ref: busId },
      Statement: {
        Effect: 'Allow',
        Action: 'events:PutEvents',
        Principal: {
          AWS: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':iam::062700129539:root']] },
        },
        Resource: { 'Fn::GetAtt': [busId, 'Arn'] },
        Condition: {
          StringEquals: {
            'events:source': 'ccgcm.docs',
            'events:detail-type': 'Docs Site Published',
          },
        },
      },
    });
    template.resourceCountIs('AWS::Events::EventBusPolicy', 1);
    expect(DOCS_PUBLISHER_ACCOUNT).toBe('062700129539');
  });

  test("passes the frontend's announcements for dev only to the dispatch function", () => {
    const [, rule] = one(
      'AWS::Events::Rule',
      (properties) => properties.EventBusName !== undefined
    );
    expect(rule.Properties.EventPattern).toEqual({
      account: [DOCS_PUBLISHER_ACCOUNT],
      source: [DOCS_PUBLISHED_SOURCE],
      'detail-type': [DOCS_PUBLISHED_DETAIL_TYPE],
      detail: { stage: ['dev'] },
    });
    expect(rule.Properties.Targets).toEqual([
      { Arn: { 'Fn::GetAtt': [dispatchId, 'Arn'] }, Id: 'Target0' },
    ]);
  });

  test('gives the dispatch function the stage, the sites, the fetch build and its buildspec', () => {
    expect(environment).toMatchObject({
      STAGE: 'dev',
      PUBLISHER_ACCOUNT: DOCS_PUBLISHER_ACCOUNT,
      INDEXED_SITES: JSON.stringify(INDEXED_SITES),
      FETCH_PROJECT_NAME: fetchProject.Properties.Name,
      FETCH_BUILDSPEC: JSON.stringify(fetchBuildSpec()),
      CONNECTION_ARN: { Ref: expect.stringMatching(/^SsmParameterValuegithubconnectionsumccrarn/) },
    });
    // Lambda's limit on all variables together is 4 KB; the values that are not references take the most.
    const literal = Object.values(environment)
      .filter((value): value is string => typeof value === 'string')
      .join('');
    expect(literal.length).toBeLessThan(3500);
  });

  test('lets the dispatch function update its own table items, start the fetch build and pass the connection, and nothing more', () => {
    const statements = statementsOf(roleOf(dispatch));
    expect(statements.slice(0, 2)).toEqual(tableStatements(parameter));
    expect(statements.slice(2).map((statement) => statement.Action)).toEqual([
      'codebuild:StartBuild',
      ['codeconnections:PassConnection', 'codestar-connections:PassConnection'],
    ]);
    expect(statements[2]!.Resource).toEqual({ 'Fn::GetAtt': [fetchId, 'Arn'] });
  });

  test('clones with its own buildspec only, and starts the pipeline on what it uploaded', () => {
    expect(fetchProject.Properties.Source).toMatchObject({ Type: 'NO_SOURCE' });
    // The project's buildspec and the override the dispatch function passes with every start are the same.
    const source = fetchProject.Properties.Source as { BuildSpec: string };
    expect(JSON.parse(source.BuildSpec)).toEqual(fetchBuildSpec());
    expect(JSON.parse(environment.FETCH_BUILDSPEC as string)).toEqual(fetchBuildSpec());
    const statements = statementsOf(roleOf(fetchProject, 'ServiceRole'));
    const actions = statements.flatMap((statement) => [statement.Action].flat());
    expect(actions).toEqual(
      expect.arrayContaining([
        'codepipeline:StartPipelineExecution',
        'codeconnections:UseConnection',
        'codeconnections:GetConnectionToken',
      ])
    );
    expect(JSON.stringify(statements)).toContain('/sources/*');
    expect(
      statements.find((statement) => statement.Action === 'codepipeline:StartPipelineExecution')!
        .Resource
    ).toMatchObject({ 'Fn::Join': ['', expect.arrayContaining([{ Ref: pipelineId }])] });
    // No write to the ingest bucket: only the Ingest step writes the index.
    expect(JSON.stringify(statements)).not.toContain('ingestbucketname');
  });

  test('runs one release at a time, with its variables and no defaults but ALLOW_MASS_DELETE', () => {
    expect(pipeline.Properties).toMatchObject({ PipelineType: 'V2', ExecutionMode: 'QUEUED' });
    expect(pipeline.Properties.Variables).toEqual([
      ...Object.entries(DOCS_INGEST_PIPELINE_VARIABLES).map(([Name, Description]) => ({
        Name,
        Description,
      })),
      {
        Name: 'ALLOW_MASS_DELETE',
        DefaultValue: '0',
        Description:
          "1 lets Ingest delete more than half of the site's documents, for a restructure",
      },
    ]);
    const stages = pipeline.Properties.Stages as {
      Name: string;
      Actions: { Configuration: Record<string, unknown> }[];
    }[];
    expect(stages.map((stage) => stage.Name)).toEqual(['Source', 'Export', 'Ingest']);
    expect(stages[0]!.Actions[0]!.Configuration).toMatchObject({
      S3ObjectKey: 'sources/unset.zip',
      PollForSourceChanges: false,
      AllowOverrideForS3ObjectKey: 'true',
    });
  });

  test('lets the Ingest step write docs/ in the ingest bucket only, with the key through S3 only, and record what it wrote', () => {
    const [, ingest] = one('AWS::CodeBuild::Project', (properties) =>
      JSON.stringify(properties.Environment).includes('INGEST_BUCKET')
    );
    const bucketArn = (suffix: string[]) => ({
      'Fn::Join': [
        '',
        [
          'arn:',
          { Ref: 'AWS::Partition' },
          ':s3:::',
          { Ref: parameter('ingestbucketname') },
          ...suffix,
        ],
      ],
    });
    const own = statementsOf(roleOf(ingest, 'ServiceRole')).filter((statement) =>
      JSON.stringify(statement).includes('SsmParameterValueorcasonardev')
    );
    expect(own).toEqual([
      {
        Effect: 'Allow',
        Action: 's3:ListBucket',
        Resource: bucketArn([]),
        Condition: { StringLike: { 's3:prefix': ['docs/*'] } },
      },
      {
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:DeleteObject'],
        Resource: bucketArn(['/docs/*']),
      },
      {
        Effect: 'Allow',
        Action: ['kms:GenerateDataKey', 'kms:Decrypt'],
        Resource: { Ref: parameter('keyarn') },
        Condition: { StringEquals: { 'kms:ViaService': 's3.ap-southeast-2.amazonaws.com' } },
      },
      ...tableStatements(parameter),
    ]);
    // The rest are CodeBuild's own: its logs, reports and the pipeline's artifacts, under the release files' key.
    const others = statementsOf(roleOf(ingest, 'ServiceRole')).filter(
      (statement) => !own.includes(statement)
    );
    expect(JSON.stringify(others)).not.toContain('SsmParameterValueorcasonardev');
    for (const statement of others.filter(usesKey)) expect(statement.Resource).toEqual(docsKeyArn);
  });

  test('exports read-only: the Export step reaches no bucket but the artifacts, and no key but theirs', () => {
    const [, exporter] = one('AWS::CodeBuild::Project', (properties) =>
      JSON.stringify(properties.Environment).includes('SITE_ORIGIN')
    );
    expect(exporter.Properties.Environment).toMatchObject({
      EnvironmentVariables: [
        { Name: 'SITE_ORIGIN', Type: 'PLAINTEXT', Value: 'https://docs.ccgcm.dev' },
      ],
    });
    const statements = statementsOf(roleOf(exporter, 'ServiceRole'));
    expect(JSON.stringify(statements)).not.toContain('SsmParameterValueorcasonardev');
    expect(statements.filter(usesKey).length).toBeGreaterThan(0);
    for (const statement of statements.filter(usesKey)) {
      expect(statement.Resource).toEqual(docsKeyArn);
    }
    const [artifactBucketId] = one('AWS::S3::Bucket', (properties) =>
      JSON.stringify(properties.LifecycleConfiguration).includes('"ExpirationInDays":30,"Status"')
    );
    for (const statement of statements.filter((s) => JSON.stringify(s.Action).includes('s3:'))) {
      expect(JSON.stringify(statement.Resource)).toContain(artifactBucketId);
    }
  });

  test('keeps each release’s files 30 days, under a rotated key of their own', () => {
    const encryption = {
      ServerSideEncryptionConfiguration: [
        {
          BucketKeyEnabled: true,
          ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: docsKeyArn },
        },
      ],
    };
    // The sources, versioned for CodePipeline's S3 source.
    template.hasResourceProperties('AWS::S3::Bucket', {
      VersioningConfiguration: { Status: 'Enabled' },
      BucketEncryption: encryption,
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({ Prefix: 'sources/', ExpirationInDays: 30, Status: 'Enabled' }),
        ]),
      },
    });
    // Each run's artifacts: the checkout and its documents.
    const [artifactBucketId] = one('AWS::S3::Bucket', (properties) =>
      JSON.stringify(properties.LifecycleConfiguration).includes('"ExpirationInDays":30,"Status"')
    );
    expect(resources[artifactBucketId]!.Properties.BucketEncryption).toEqual(encryption);
    expect(pipeline.Properties.ArtifactStore).toEqual({
      Type: 'S3',
      Location: { Ref: artifactBucketId },
      EncryptionKey: { Id: docsKeyArn, Type: 'KMS' },
    });
    expect(resources[keyId]!.Properties.EnableKeyRotation).toBe(true);
  });

  test('keeps each build’s log as long as the stack’s other logs', () => {
    const retention = getOrcaSonarStatelessStackProps('DEV').logRetention;
    for (const name of [
      docsFetchProjectName('dev'),
      docsExportProjectName('dev'),
      docsIngestProjectName('dev'),
    ]) {
      const [logGroupId, logGroup] = one(
        'AWS::Logs::LogGroup',
        (properties) => properties.LogGroupName === `/aws/codebuild/${name}`
      );
      expect(logGroup.Properties.RetentionInDays).toBe(retention);
      const [, project] = one('AWS::CodeBuild::Project', (properties) => properties.Name === name);
      expect(project.Properties.LogsConfig).toEqual({
        CloudWatchLogs: { GroupName: { Ref: logGroupId }, Status: 'ENABLED' },
      });
    }
  });

  test('lets the pipeline’s role alone take the source action’s role', () => {
    const [, sourceRole] = ofType('AWS::IAM::Role').find(([id]) =>
      id.startsWith('DocsIngestSourceActionRole')
    )!;
    expect(
      (sourceRole.Properties.AssumeRolePolicyDocument as { Statement: Statement[] }).Statement
    ).toEqual([
      {
        Action: 'sts:AssumeRole',
        Effect: 'Allow',
        Principal: { AWS: { 'Fn::GetAtt': [roleOf(pipeline, 'RoleArn'), 'Arn'] } },
      },
    ]);
  });

  test('alarms on starts that fail and on refused announcements', () => {
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      LogGroupName: { Ref: Match.stringLikeRegexp('^IngestDispatchFunctionLogGroup') },
      FilterPattern: '{ $.outcome = "rejected-invalid" }',
      MetricTransformations: [Match.objectLike({ MetricName: 'DocsAnnouncementsRejected' })],
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'Errors',
      Dimensions: [{ Name: 'FunctionName', Value: { Ref: dispatchId } }],
      Threshold: 1,
    });
  });

  test("names prod's bus, pipeline and fetch build for prod, and points its links at prod's docs site", () => {
    const prod = Template.fromStack(statelessStack('PROD'));
    prod.hasResourceProperties('AWS::Events::EventBus', { Name: 'orcasonar-docs-prod' });
    prod.hasResourceProperties('AWS::CodePipeline::Pipeline', { Name: 'OrcaSonarDocsIngest-prod' });
    prod.hasResourceProperties('AWS::CodeBuild::Project', { Name: 'orcasonar-docs-fetch-prod' });
    prod.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: Match.objectLike({ detail: { stage: ['prod'] } }),
    });
    prod.hasResourceProperties('AWS::CodeBuild::Project', {
      Environment: Match.objectLike({
        EnvironmentVariables: [
          { Name: 'SITE_ORIGIN', Type: 'PLAINTEXT', Value: 'https://docs.ccgcm.org' },
        ],
      }),
    });
  });
});

describe('build commands', () => {
  const bash = (script: string, options: { env?: Record<string, string>; cwd?: string } = {}) => {
    const result = spawnSync('bash', ['-c', script], {
      env: { PATH: process.env.PATH ?? '', ...options.env },
      cwd: options.cwd,
      encoding: 'utf8',
    });
    return { status: result.status ?? -1, output: result.stdout + result.stderr };
  };

  describe('toolkit ref check', () => {
    test.each(['v1.0.0', 'v1.1.0-rc.1', 'a'.repeat(40)])('lets a run with %p install', (ref) => {
      expect(bash(REFUSE_UNPINNED_TOOLKIT_REF, { env: { TOOLKIT_REF: ref } }).status).toBe(0);
    });

    test.each(['latest', 'main', '', 'v0.3', 'a1b2c3d'])('stops a run with %p', (ref) => {
      const { status, output } = bash(REFUSE_UNPINNED_TOOLKIT_REF, { env: { TOOLKIT_REF: ref } });
      expect(status).toBe(1);
      expect(output).toContain('is not a docs-toolkit release tag or full commit');
    });
  });

  test('installs a v1 release from its lockfile, and stops on one with none', () => {
    const run = (files: string[], corepackExit = 0) => {
      const root = mkdtempSync(join(tmpdir(), 'toolkit-'));
      try {
        const [toolkit, bin, stubs] = ['docs-toolkit', 'bin', 'stubs'].map((name) =>
          join(root, name)
        );
        for (const folder of [toolkit!, bin!, stubs!]) mkdirSync(folder);
        for (const file of files) writeFileSync(join(toolkit!, file), '');
        const log = join(root, 'log');
        writeFileSync(
          join(stubs!, 'corepack'),
          `#!/bin/sh\necho "corepack $*" >> "${log}"\nexit ${corepackExit}\n`,
          { mode: 0o755 }
        );
        const { status, output } = bash(INSTALL_TOOLKIT_RELEASE, {
          env: {
            PATH: `${stubs}:${process.env.PATH}`,
            TOOLKIT_DIR: toolkit!,
            TOOLKIT_BIN: bin!,
            TOOLKIT_REF: 'v9.9.9',
          },
        });
        const calls = existsSync(log) ? readFileSync(log, 'utf8').trim() : '';
        const wrapper = existsSync(join(bin!, 'umccr-docs'))
          ? readFileSync(join(bin!, 'umccr-docs'), 'utf8')
          : '';
        return { status, output, calls, wrapper, toolkit: toolkit! };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const installed = run(['pnpm-lock.yaml', 'package.json']);
    expect(installed.status).toBe(0);
    expect(installed.calls).toBe('corepack pnpm install --frozen-lockfile --reporter=append-only');
    expect(installed.wrapper).toBe(
      `#!/bin/sh\nexec node ${installed.toolkit}/scripts/cli.ts "$@"\n`
    );
    const old = run(['pyproject.toml']);
    expect(old.status).toBe(1);
    expect(old.output).toContain('has no pnpm-lock.yaml: it is older than v1.0.0');
    expect(old.calls).toBe('');
    // A failed install stops there, before the wrapper, rather than at the first umccr-docs command.
    const failed = run(['pnpm-lock.yaml', 'package.json'], 1);
    expect(failed.status).toBe(1);
    expect(failed.output).toContain(
      'Could not install docs-toolkit v9.9.9 from its pnpm-lock.yaml'
    );
    expect(failed.wrapper).toBe('');
  });

  describe('export', () => {
    /** Runs Export in a checkout, with `umccr-docs` replaced by a stub that writes `documents` into `--out`. */
    const exportRun = (documents: Record<string, string>, env: Record<string, string> = {}) => {
      const root = mkdtempSync(join(tmpdir(), 'export-'));
      try {
        const [checkout, stubs] = ['checkout', 'stubs'].map((name) => join(root, name));
        mkdirSync(checkout!);
        mkdirSync(stubs!);
        const fixtures = join(root, 'fixtures');
        for (const [name, text] of Object.entries(documents)) {
          mkdirSync(join(fixtures, name, '..'), { recursive: true });
          writeFileSync(join(fixtures, name), text);
        }
        mkdirSync(fixtures, { recursive: true });
        writeFileSync(
          join(stubs!, 'umccr-docs'),
          [
            '#!/bin/bash',
            `echo "umccr-docs $*" > "${root}/args"`,
            'while [ "$#" -gt 0 ]; do [ "$1" = --out ] && out="$2"; shift; done',
            'mkdir -p "$out"',
            `cp -R "${fixtures}/." "$out/"`,
          ].join('\n'),
          { mode: 0o755 }
        );
        const result = bash(EXPORT_COMMAND, {
          cwd: checkout,
          env: {
            PATH: `${stubs}:${process.env.PATH}`,
            SLUG: 'platform',
            REPO: 'umccr/docs-platform',
            COMMIT: 'c'.repeat(40),
            CONFIG_PATH: 'docs-site.yml',
            SITE_ORIGIN: 'https://docs.ccgcm.dev',
            ...env,
          },
        });
        const read = (name: string) => readFileSync(join(checkout!, 'out', 'kb', name), 'utf8');
        const args = existsSync(join(root, 'args'))
          ? readFileSync(join(root, 'args'), 'utf8').trim()
          : '';
        return { ...result, read, args, root };
      } catch (error) {
        rmSync(root, { recursive: true, force: true });
        throw error;
      }
    };

    test('exports from the source root, and points docs.umccr.org links at the stage’s docs site only', () => {
      const run = exportRun({
        'platform/onboarding.md':
          '[Next](https://docs.umccr.org/platform/next/) and https://docs.umccr.org.au/x and https://docs.umccr.org\n',
        'platform/onboarding.md.metadata.json':
          '{"metadataAttributes":{"url":"https://docs.umccr.org/platform/onboarding/"}}\n',
      });
      try {
        expect(run.status).toBe(0);
        expect(run.args).toBe(
          `umccr-docs export-kb --config docs-site.yml --slug platform --out out/kb --commit ${'c'.repeat(40)}`
        );
        expect(run.read('platform/onboarding.md')).toBe(
          '[Next](https://docs.ccgcm.dev/platform/next/) and https://docs.umccr.org.au/x and https://docs.ccgcm.dev\n'
        );
        expect(run.read('platform/onboarding.md.metadata.json')).toContain(
          '"url":"https://docs.ccgcm.dev/platform/onboarding/"'
        );
        expect(run.output).toContain('platform: 1 documents from umccr/docs-platform');
      } finally {
        rmSync(run.root, { recursive: true, force: true });
      }
    });

    test('refuses an export with no documents', () => {
      const run = exportRun({ 'platform/only.json': '{}' });
      try {
        expect(run.status).toBe(1);
        expect(run.output).toContain('The platform export has no documents');
      } finally {
        rmSync(run.root, { recursive: true, force: true });
      }
    });

    test('refuses a slug that is not one, before exporting', () => {
      const run = exportRun({ 'a.md': 'a' }, { SLUG: '../platform' });
      try {
        expect(run.status).toBe(1);
        expect(run.output).toContain("SLUG '../platform' is not a site slug");
        expect(run.args).toBe('');
      } finally {
        rmSync(run.root, { recursive: true, force: true });
      }
    });
  });

  describe('ingest', () => {
    /**
     * Runs Ingest in an export with `files`, with `aws` replaced by a stub: `remote` objects under the prefix, of which
     * the dry run deletes `deletes`, counted as the CLI counts them (as JSON, one number; as text, one per page of
     * 1,000), and a release check that `claim` answers. Answers what the release check and the real sync were called
     * with, if they were.
     */
    const ingest = (
      options: {
        files?: string[];
        remote?: string;
        deletes?: number;
        claim?: 'ok' | 'newer' | 'error';
        env?: Record<string, string>;
      } = {}
    ) => {
      const root = mkdtempSync(join(tmpdir(), 'ingest-'));
      try {
        const [kb, stubs] = ['kb', 'stubs'].map((name) => join(root, name));
        mkdirSync(stubs!);
        mkdirSync(kb!);
        for (const file of options.files ?? ['onboarding.md', 'onboarding.md.metadata.json']) {
          writeFileSync(join(kb!, file), 'x');
        }
        const deletes = Array.from(
          { length: options.deletes ?? 0 },
          (_, index) => `(dryrun) delete: s3://bucket/docs/platform/old-${index}.md`
        ).join('\n');
        const claim = {
          ok: ':',
          newer:
            'echo "An error occurred (ConditionalCheckFailedException) when calling the UpdateItem operation: The conditional request failed" >&2; exit 254',
          error:
            'echo "An error occurred (AccessDeniedException) when calling the UpdateItem operation: denied" >&2; exit 254',
        }[options.claim ?? 'ok'];
        writeFileSync(
          join(stubs!, 'aws'),
          [
            '#!/bin/bash',
            'case "$*" in',
            `  "s3api list-objects-v2 "*"--output json"*) echo "${options.remote ?? '10'}" ;;`,
            `  "s3api list-objects-v2 "*) printf '1000\n%s\n' "${options.remote ?? '10'}" ;;`,
            `  "dynamodb update-item "*) printf '%s\n' "$@" >> "${root}/claimed"; ${claim} ;;`,
            `  *--dryrun*) printf '%s\\n' "(dryrun) upload: ./onboarding.md to s3://bucket/docs/platform/onboarding.md" ${deletes ? `"${deletes.split('\n').join('" "')}"` : ''} ;;`,
            `  "s3 sync "*) echo "aws $*" >> "${root}/synced" ;;`,
            '  *) echo "unexpected: $*" >&2; exit 2 ;;',
            'esac',
          ].join('\n'),
          { mode: 0o755 }
        );
        const result = bash(INGEST_COMMAND, {
          cwd: kb,
          env: {
            PATH: `${stubs}:${process.env.PATH}`,
            SLUG: 'platform',
            COMMIT: 'c'.repeat(40),
            RELEASE: '7',
            INGEST_BUCKET: 'bucket',
            TABLE_NAME: 'table',
            ALLOW_MASS_DELETE: '0',
            ...options.env,
          },
        });
        const read = (name: string) =>
          existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8').trim() : '';
        return { ...result, synced: read('synced'), claimed: read('claimed') };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };

    test('mirrors the export into docs/<slug>/, deleting what it no longer has', () => {
      const { status, synced, output } = ingest({ remote: '10', deletes: 2 });
      expect(status).toBe(0);
      expect(synced).toBe('aws s3 sync . s3://bucket/docs/platform/ --delete --no-progress');
      expect(output).toContain(
        'platform: 1 documents; 10 objects under docs/platform/, 2 to delete'
      );
    });

    test('writes a site’s first release', () => {
      expect(ingest({ remote: '0', deletes: 0 }).synced).toContain('s3://bucket/docs/platform/');
    });

    test('refuses to delete more than half of what is there, unless ALLOW_MASS_DELETE is 1', () => {
      const refused = ingest({ remote: '10', deletes: 6 });
      expect(refused.status).toBe(1);
      expect(refused.synced).toBe('');
      expect(refused.output).toContain('would delete 6 of the 10 objects under docs/platform/');
      expect(refused.output).toContain(`sources/platform/${'c'.repeat(40)}.zip`);
      const allowed = ingest({ remote: '10', deletes: 6, env: { ALLOW_MASS_DELETE: '1' } });
      expect(allowed.status).toBe(0);
      expect(allowed.synced).not.toBe('');
    });

    test.each(['true', 'yes', '2'])(
      'refuses ALLOW_MASS_DELETE=%p, so it never deletes by mistake',
      (value) => {
        const { status, output, synced } = ingest({ env: { ALLOW_MASS_DELETE: value } });
        expect(status).toBe(1);
        expect(output).toContain(`ALLOW_MASS_DELETE must be 1, 0 or empty, not '${value}'`);
        expect(synced).toBe('');
      }
    );

    test('refuses an export with no documents, rather than empty the site', () => {
      const { status, output, synced } = ingest({ files: ['only.json'] });
      expect(status).toBe(1);
      expect(output).toContain('refusing to empty docs/platform/');
      expect(synced).toBe('');
    });

    test.each(['', '../platform', 'platform/x', 'Platform'])('refuses the slug %p', (slug) => {
      const { status, synced } = ingest({ env: { SLUG: slug } });
      expect(status).toBe(1);
      expect(synced).toBe('');
    });

    test('stops when the objects cannot be counted', () => {
      const { status, output } = ingest({ remote: 'None' });
      expect(status).toBe(1);
      expect(output).toContain('Cannot count the objects under s3://bucket/docs/platform/');
    });

    test('counts every object of a large site, over all its pages', () => {
      const { status, output } = ingest({ remote: '1356', deletes: 2 });
      expect(status).toBe(0);
      expect(output).toContain('1356 objects under docs/platform/, 2 to delete');
    });

    test('records the release as the newest written for its site, then writes it', () => {
      const { status, claimed, synced } = ingest();
      expect(status).toBe(0);
      expect(claimed.split('\n')).toEqual(
        expect.arrayContaining([
          'table',
          '{"pk":{"S":"ingest"},"sk":{"S":"written#platform"}}',
          'attribute_not_exists(#release) OR #release <= :release',
        ])
      );
      expect(claimed).toContain(`{":release":{"N":"7"},":commit":{"S":"${'c'.repeat(40)}"}`);
      expect(synced).not.toBe('');
    });

    test('writes nothing for a release older than the newest written, and succeeds', () => {
      const { status, output, synced } = ingest({ claim: 'newer' });
      expect(status).toBe(0);
      expect(output).toContain(
        'platform: release 7 is older than the newest release written: nothing written'
      );
      expect(synced).toBe('');
    });

    test('stops when the release cannot be checked', () => {
      const { status, output, synced } = ingest({ claim: 'error' });
      expect(status).toBe(1);
      expect(output).toContain('Cannot check release 7 of platform against the newest written');
      expect(output).toContain('AccessDeniedException');
      expect(synced).toBe('');
    });

    test('writes a run started by hand, release 0, without checking or recording it', () => {
      const { status, output, claimed, synced } = ingest({ env: { RELEASE: '0' } });
      expect(status).toBe(0);
      expect(output).toContain('Release 0, a run started by hand');
      expect(claimed).toBe('');
      expect(synced).not.toBe('');
    });

    test.each<Record<string, string>>([{ RELEASE: 'x' }, { RELEASE: '07' }, { COMMIT: 'abc' }])(
      'refuses %p before recording or writing anything',
      (env) => {
        const { status, claimed, synced } = ingest({ env });
        expect(status).toBe(1);
        expect(claimed).toBe('');
        expect(synced).toBe('');
      }
    );
  });

  describe('fetch', () => {
    const command = (fetchBuildSpec() as { phases: { build: { commands: string[] } } }).phases.build
      .commands[0]!;

    test('uploads the checkout and starts the pipeline on that object, with the run’s variables', () => {
      const root = mkdtempSync(join(tmpdir(), 'fetch-'));
      try {
        const [checkout, stubs] = ['checkout', 'stubs'].map((name) => join(root, name));
        mkdirSync(join(checkout!, '.git'), { recursive: true });
        mkdirSync(stubs!);
        writeFileSync(join(checkout!, 'docs-site.yml'), 'slug: platform\n');
        // A module the checkout could plant: Python in isolated mode must not import it.
        writeFileSync(join(checkout!, 'json.py'), 'raise SystemExit("planted json.py ran")\n');
        writeFileSync(join(stubs!, 'zip'), `#!/bin/sh\necho "zip $*" >> "${root}/log"\n`, {
          mode: 0o755,
        });
        writeFileSync(
          join(stubs!, 'aws'),
          `#!/bin/sh\necho "aws $*" >> "${root}/log"\ncase "$*" in *file://*) cat /tmp/start.json > "${root}/start.json" ;; esac\n`,
          { mode: 0o755 }
        );
        const variables = {
          SLUG: 'platform',
          REPO: 'umccr/docs-platform',
          COMMIT: 'c'.repeat(40),
          RELEASE: '12',
          CONFIG_PATH: 'docs-site.yml',
          TOOLKIT_REF: 'v1.0.0',
        };
        const { status, output } = bash(command, {
          cwd: checkout,
          env: {
            PATH: `${stubs}:${process.env.PATH}`,
            SOURCE_BUCKET: 'source-bucket',
            PIPELINE_NAME: 'OrcaSonarDocsIngest-dev',
            SOURCE_ACTION: 'Source',
            ...variables,
          },
        });
        expect(output).not.toContain('planted');
        expect(status).toBe(0);
        const key = `sources/platform/${'c'.repeat(40)}.zip`;
        expect(readFileSync(join(root, 'log'), 'utf8').trim().split('\n')).toEqual([
          'zip -q -r -X -y /tmp/source.zip . -x .git/*',
          `aws s3 cp --only-show-errors /tmp/source.zip s3://source-bucket/${key}`,
          'aws codepipeline start-pipeline-execution --cli-input-json file:///tmp/start.json',
        ]);
        expect(JSON.parse(readFileSync(join(root, 'start.json'), 'utf8'))).toEqual({
          name: 'OrcaSonarDocsIngest-dev',
          variables: Object.entries(variables).map(([name, value]) => ({ name, value })),
          sourceRevisions: [
            { actionName: 'Source', revisionType: 'S3_OBJECT_KEY', revisionValue: key },
          ],
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('refuses a slug that is not one, before uploading anything', () => {
      const { status, output } = bash(command, { env: { SLUG: 'a/b', COMMIT: 'c' } });
      expect(status).toBe(1);
      expect(output).toContain("SLUG 'a/b' is not a site slug");
    });
  });

  describe('symlink check', () => {
    /** Runs the check in a checkout with `links` (name -> target). */
    const check = (links: Record<string, string>) => {
      const checkout = mkdtempSync(join(tmpdir(), 'fetch-build-'));
      try {
        mkdirSync(join(checkout, '.git'));
        mkdirSync(join(checkout, 'docs'));
        writeFileSync(join(checkout, '.git', 'config'), '[core]\n');
        writeFileSync(join(checkout, 'README.md'), '# Readme\n');
        for (const [name, target] of Object.entries(links)) {
          symlinkSync(target, join(checkout, name));
        }
        return bash(['set -euo pipefail', ...REFUSE_ESCAPING_SYMLINKS].join('\n'), {
          cwd: checkout,
        });
      } finally {
        rmSync(checkout, { recursive: true, force: true });
      }
    };

    test('passes links that stay inside the repository', () => {
      expect(check({ 'docs/index.md': '../README.md', 'docs/up': '..' }).status).toBe(0);
    });

    test.each([
      ['an absolute path on the host', '/etc/hosts'],
      ['a path above the checkout', '../../outside'],
      ['the clone’s git state', '../.git/config'],
      ['a target that does not exist', '/nonexistent/deeper/path'],
    ])('refuses a link to %s', (_label, target) => {
      const { status, output } = check({ 'docs/escape': target });
      expect(status).toBe(1);
      expect(output).toContain('./docs/escape is a symlink leading outside the repository');
    });
  });
});
