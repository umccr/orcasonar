// umccr/docs-platform holds an earlier copy of these tests and the construct, from before dev and per-stage stack names.
import { App, CfnOutput, CfnWaitConditionHandle, Stack, StackProps } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import type { Construct } from 'constructs';
import {
  DEPLOYMENT_STAGES,
  DeploymentPipeline,
  DeploymentPipelineProps,
  githubConnectionParameter,
  PROMOTE_TO_PROD,
} from '../infrastructure/toolchain/deployment-pipeline';
import { STAGE_ENVIRONMENTS, TOOLCHAIN_ENVIRONMENT } from '../infrastructure/environments';

interface SampleStackProps extends StackProps {
  readonly greeting: string;
}

class SampleStack extends Stack {
  constructor(scope: Construct, id: string, props: SampleStackProps) {
    super(scope, id, props);
    new CfnWaitConditionHandle(this, 'Placeholder');
    new CfnOutput(this, 'Greeting', { value: props.greeting });
  }
}

type Action = {
  Name: string;
  RunOrder?: number;
  TimeoutInMinutes?: number;
  Configuration?: Record<string, unknown>;
};
type PipelineProperties = {
  Name: string;
  Stages: Array<{ Name: string; Actions: Action[] }>;
  Triggers?: unknown[];
};
type Statement = { Action: string | string[]; Resource: unknown };

const ENVIRONMENTS = STAGE_ENVIRONMENTS;

const build = (overrides: Partial<DeploymentPipelineProps<SampleStackProps>> = {}) => {
  const app = new App();
  const toolchain = new Stack(app, 'Toolchain', { env: TOOLCHAIN_ENVIRONMENT });
  const deployment = new DeploymentPipeline<SampleStackProps>(toolchain, 'DeploymentPipeline', {
    pipelineName: 'Sample',
    repository: 'umccr/sample',
    includedFilePaths: ['infrastructure/**'],
    excludedFilePaths: ['**/*.md'],
    stack: SampleStack,
    stackId: 'SampleStack',
    stackNames: { dev: 'dev-SampleStack', prod: 'prod-SampleStack' },
    stackProps: {
      dev: { greeting: 'dev' },
      prod: { greeting: 'prod' },
    },
    environments: ENVIRONMENTS,
    tags: { 'umccr-org:Product': 'Sample' },
    tests: { UnitTest: { commands: ['pnpm test'] } },
    synth: { commands: ['pnpm cdk synth'] },
    ...overrides,
  });
  return { app, toolchain, deployment };
};

const pipelineOf = (template: Template): PipelineProperties =>
  (
    Object.values(template.findResources('AWS::CodePipeline::Pipeline'))[0] as {
      Properties: PipelineProperties;
    }
  ).Properties;

describe('DeploymentPipeline', () => {
  const { app, toolchain, deployment } = build();
  const template = Template.fromStack(toolchain);
  const pipeline = pipelineOf(template);

  test.each(DEPLOYMENT_STAGES)(
    "deploys the stack to %s under that stage's name, with its props and tags",
    (stage) => {
      const stack = deployment.stacks[stage]!;
      expect(stack.stackName).toBe(`${stage}-SampleStack`);
      expect(stack.account).toBe(ENVIRONMENTS[stage].account);
      Template.fromStack(stack).hasOutput('Greeting', { Value: stage });
      expect(stack.tags.tagValues()).toEqual({
        'umccr-org:Product': 'Sample',
        'umccr-org:Creator': 'CDK',
        'umccr-org:Service': 'SampleStack',
        'umccr-org:Source': 'https://github.com/umccr/sample',
      });
    }
  );

  test('deploys dev, then prod, which starts with PromoteToProd', () => {
    expect(pipeline.Name).toBe('Sample');
    expect(pipeline.Stages.map((stage) => stage.Name)).toEqual([
      'Source',
      'Build',
      'UpdatePipeline',
      'Dev',
      'Prod',
    ]);
    const prod = pipeline.Stages.find((stage) => stage.Name === 'Prod')!.Actions;
    const approval = prod.find((action) => action.Name === PROMOTE_TO_PROD)!;
    expect(approval.TimeoutInMinutes).toBe(60);
    for (const action of prod.filter((candidate) => candidate !== approval)) {
      expect(action.RunOrder!).toBeGreaterThan(approval.RunOrder!);
    }
    const dev = pipeline.Stages.find((stage) => stage.Name === 'Dev')!.Actions;
    expect(dev.map((action) => action.Name)).not.toContain(PROMOTE_TO_PROD);
  });

  test('runs the tests before synth', () => {
    const build = pipeline.Stages.find((stage) => stage.Name === 'Build')!.Actions;
    const runOrder = (name: string) => build.find((action) => action.Name === name)!.RunOrder!;
    expect(runOrder('UnitTest')).toBeLessThan(runOrder('Synth'));
  });

  test('starts on pushes to the branch that match the file filters', () => {
    expect(pipeline.Triggers).toEqual([
      {
        ProviderType: 'CodeStarSourceConnection',
        GitConfiguration: {
          SourceActionName: pipeline.Stages[0].Actions[0].Name,
          Push: [
            {
              Branches: { Includes: ['main'] },
              FilePaths: { Includes: ['infrastructure/**'], Excludes: ['**/*.md'] },
            },
          ],
        },
      },
    ]);
  });

  test('names its Slack notification rule after the pipeline', () => {
    template.hasResourceProperties('AWS::CodeStarNotifications::NotificationRule', {
      Name: 'Sample',
    });
  });

  test("reads the source through its organisation's connection, and may use it under either prefix", () => {
    const parameter = Object.entries(
      template.toJSON().Parameters as Record<string, { Default?: string }>
    ).find(([, candidate]) => candidate.Default === '/github-connections/umccr/arn');
    expect(parameter).toBeDefined();
    const connection = { Ref: parameter![0] };
    expect(pipeline.Stages[0]!.Actions[0]!.Configuration).toMatchObject({
      ConnectionArn: connection,
    });
    const statements = Object.values(template.findResources('AWS::IAM::Policy')).flatMap(
      (policy) =>
        (policy as { Properties: { PolicyDocument: { Statement: Statement[] } } }).Properties
          .PolicyDocument.Statement
    );
    for (const action of ['codestar-connections:UseConnection', 'codeconnections:UseConnection']) {
      expect(
        statements.some(
          (statement) =>
            [statement.Action].flat().includes(action) &&
            JSON.stringify(statement.Resource) === JSON.stringify(connection)
        )
      ).toBe(true);
    }
  });

  // The stages deploy in the pipeline's own account, so its deploy role reads the artifacts without a key of its own.
  test("encrypts artifacts with the account's AWS-managed S3 key, and keeps nothing after a failed first create", () => {
    template.resourceCountIs('AWS::KMS::Key', 0);
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: Match.objectEquals({ SSEAlgorithm: 'aws:kms' }) },
        ],
      },
    });
    const policies = Object.values(template.toJSON().Resources as Record<string, object>).map(
      (resource) => (resource as { DeletionPolicy?: string }).DeletionPolicy
    );
    expect(policies).not.toContain('Retain');
    template.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'RetainExceptOnCreate' });
  });

  test('names nothing after OrcaBus', () => {
    const assembly = app.synth();
    const templates = assembly.stacksRecursively.map((stack) => JSON.stringify(stack.template));
    expect(templates.length).toBe(3);
    for (const text of templates) {
      expect(text.toLowerCase()).not.toContain('orcabus');
    }
  });
});

describe('DeploymentPipeline options', () => {
  // CloudFormation would accept the template, and CodePipeline refuse it while creating the pipeline.
  test('refuses trigger lists CodePipeline would reject, as it is built', () => {
    expect(() =>
      build({ excludedFilePaths: Array.from({ length: 9 }, (_, index) => `p${index}/**`) })
    ).toThrow(/maximum length of filePathsExcludes .* is 8, got 9/);
  });

  test.each([
    ['no file filters', undefined],
    ['empty file filters', []],
  ])('starts on every push to the branch with %s', (_label, paths) => {
    const { toolchain } = build({ includedFilePaths: paths, excludedFilePaths: paths });
    expect(pipelineOf(Template.fromStack(toolchain)).Triggers).toBeUndefined();
  });

  test('builds another branch, and links the source tag to it', () => {
    const { deployment } = build({ branch: 'release' });
    expect(deployment.stacks.dev!.tags.tagValues()['umccr-org:Source']).toBe(
      'https://github.com/umccr/sample/tree/release'
    );
  });

  test('deploys dev alone, with no approval and no prod stack', () => {
    const { app, toolchain, deployment } = build({ stages: ['dev'] });
    const stages = pipelineOf(Template.fromStack(toolchain)).Stages;
    expect(stages.map((stage) => stage.Name)).toEqual(['Source', 'Build', 'UpdatePipeline', 'Dev']);
    expect(stages.flatMap((stage) => stage.Actions.map((action) => action.Name))).not.toContain(
      PROMOTE_TO_PROD
    );
    expect(Object.keys(deployment.stacks)).toEqual(['dev']);
    expect(app.synth().stacksRecursively.map((stack) => stack.stackName)).not.toContain(
      'prod-SampleStack'
    );
  });

  test('deploys the stages in order, whatever order they are given in', () => {
    const { toolchain } = build({ stages: ['prod', 'dev'] });
    const stages = pipelineOf(Template.fromStack(toolchain)).Stages.map((stage) => stage.Name);
    expect(stages.slice(-2)).toEqual(['Dev', 'Prod']);
  });

  test('refuses a pipeline with no stage', () => {
    expect(() => build({ stages: [] })).toThrow(/deploys no stage/);
  });

  test('without Slack notifications, has no rule and reads no Slack parameter', () => {
    const { toolchain } = build({ slackNotification: false });
    const template = Template.fromStack(toolchain);
    template.resourceCountIs('AWS::CodeStarNotifications::NotificationRule', 0);
    expect(JSON.stringify(template.toJSON().Parameters)).not.toContain('chatbot_arn');
  });

  test.each([
    ['umccr/orcasonar', '/github-connections/umccr/arn'],
    ['OrcaBus/service-sample', '/github-connections/orcabus/arn'],
  ])("reads %s's connection from %s", (repository, parameter) => {
    expect(githubConnectionParameter(repository)).toBe(parameter);
  });
});
