import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import type { Construct } from 'constructs';
import { TOOLCHAIN_ENVIRONMENT } from '../infrastructure/environments';
import { ACCOUNTS } from '../infrastructure/shared/platform';
import { PIPELINE_BRANCH } from '../infrastructure/stage/config';
import { OrcaSonarStatefulStack } from '../infrastructure/stage/stateful-stack';
import { OrcaSonarStatelessStack } from '../infrastructure/stage/stateless-stack';
import { StatefulStack } from '../infrastructure/toolchain/stateful-stack';
import { StatelessStack } from '../infrastructure/toolchain/stateless-stack';

// The stage stacks have their own tests; mocking them keeps these to the pipelines.
jest.mock('../infrastructure/stage/stateful-stack', () => ({
  OrcaSonarStatefulStack: jest.fn((scope: Construct, id: string) => {
    const stack = new Stack(scope, id);
    new (jest.requireActual('aws-cdk-lib').CfnWaitConditionHandle)(stack, 'Placeholder');
    return stack;
  }),
}));
jest.mock('../infrastructure/stage/stateless-stack', () => ({
  OrcaSonarStatelessStack: jest.fn((scope: Construct, id: string) => {
    const stack = new Stack(scope, id);
    new (jest.requireActual('aws-cdk-lib').CfnWaitConditionHandle)(stack, 'Placeholder');
    return stack;
  }),
}));

type Pipeline = {
  Name: string;
  Stages: Array<{ Name: string; Actions: Array<{ Configuration?: Record<string, unknown> }> }>;
};
type Statement = { Action: string | string[]; Resource: unknown };

const pipelineOf = (stack: Stack, name: string): Pipeline => {
  const pipelines = Object.values(
    Template.fromStack(stack).findResources('AWS::CodePipeline::Pipeline')
  ).map((resource) => (resource as { Properties: Pipeline }).Properties);
  const pipeline = pipelines.find((candidate) => candidate.Name === name);
  expect(pipeline).toBeDefined();
  return pipeline!;
};

describe.each([
  [
    'stateful',
    StatefulStack,
    'OrcaSonarStateful',
    OrcaSonarStatefulStack,
    'OrcaSonarStatefulStack',
  ],
  [
    'stateless',
    StatelessStack,
    'OrcaSonarStateless',
    OrcaSonarStatelessStack,
    'OrcaSonarStatelessStack',
  ],
])('%s pipeline', (_mode, Toolchain, pipelineName, StageStack, stackId) => {
  const app = new App();
  const stack = new Toolchain(app, `Test${pipelineName}`, { env: TOOLCHAIN_ENVIRONMENT });
  const template = Template.fromStack(stack);

  test(`builds umccr/orcasonar at ${PIPELINE_BRANCH}, through the umccr organisation's shared connection`, () => {
    const pipeline = pipelineOf(stack, pipelineName);
    expect(pipeline.Stages[0]!.Actions[0]!.Configuration).toMatchObject({
      FullRepositoryId: 'umccr/orcasonar',
      BranchName: PIPELINE_BRANCH,
      ConnectionArn: { Ref: connectionParameter(template) },
    });
  });

  test('may use the connection under either service prefix', () => {
    const connection = { Ref: connectionParameter(template) };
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

  // Prod waits for its DNS zone and pool: it gets a pipeline stage once DEPLOYED_STAGES names it.
  test('deploys dev only, with no approval', () => {
    const stages = pipelineOf(stack, pipelineName).Stages.map((stage) => stage.Name);
    expect(stages).toEqual(['Source', 'Build', 'UpdatePipeline', 'Dev']);
  });

  test('posts nothing to Slack, and reads no Slack parameter', () => {
    template.resourceCountIs('AWS::CodeStarNotifications::NotificationRule', 0);
    expect(JSON.stringify(template.toJSON().Parameters)).not.toContain('chatbot_arn');
  });

  // Both stages share umccr-intelligence-prod, so each stage's stack has its own name: the one `pnpm cdk-stage`
  // deploys by hand, which the pipeline then takes over.
  test(`deploys ${stackId} to the intelligence account as Dev-${stackId}, tagged as OrcaSonar`, () => {
    const calls = jest.mocked(StageStack).mock.calls;
    expect(calls.map(([, , props]) => props.stackName)).toEqual([`Dev-${stackId}`]);
    for (const [, , props] of calls) {
      expect(props.env?.account).toBe(ACCOUNTS.intelligence.account);
      expect(props.tags).toMatchObject({
        'umccr-org:Product': 'OrcaSonar',
        'umccr-org:Source': `https://github.com/umccr/orcasonar${PIPELINE_BRANCH === 'main' ? '' : `/tree/${PIPELINE_BRANCH}`}`,
      });
    }
  });
});

/** The logical ID of the template parameter that reads `/github-connections/umccr/arn`. */
function connectionParameter(template: Template): string {
  const parameters = Object.entries(
    template.toJSON().Parameters as Record<string, { Type: string; Default?: string }>
  ).filter(([, parameter]) => parameter.Default === '/github-connections/umccr/arn');
  expect(parameters).toHaveLength(1);
  return parameters[0]![0];
}
