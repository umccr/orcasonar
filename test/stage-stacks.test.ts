import { App, Stack } from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import { ACCOUNTS } from '../infrastructure/shared/platform';
import { DEPLOYED_STAGES } from '../infrastructure/stage/config';
import { addStageStacks } from '../infrastructure/stage/stage-stacks';

// The stage stacks have their own tests; these cover how `pnpm cdk-stage` names and orders them.
jest.mock('../infrastructure/stage/stateful-stack', () => ({
  OrcaSonarStatefulStack: jest.fn((scope: Construct, id: string, props: object) => {
    const stack = new Stack(scope, id, props);
    new (jest.requireActual('aws-cdk-lib').CfnWaitConditionHandle)(stack, 'Placeholder');
    return stack;
  }),
}));
jest.mock('../infrastructure/stage/stateless-stack', () => ({
  OrcaSonarStatelessStack: jest.fn((scope: Construct, id: string, props: object) => {
    const stack = new Stack(scope, id, props);
    new (jest.requireActual('aws-cdk-lib').CfnWaitConditionHandle)(stack, 'Placeholder');
    return stack;
  }),
}));

describe('stage stacks deployed by hand', () => {
  const { stateful, stateless } = addStageStacks(new App(), 'DEV');

  test('deploys dev only, for now', () => {
    expect(DEPLOYED_STAGES).toEqual(['DEV']);
  });

  // `cdk deploy Dev/OrcaSonarStatefulStack`; the names are the pipelines', so they take the stacks over in place.
  test('builds both stacks under Dev, named for the stage, in the intelligence account', () => {
    expect([stateful.node.path, stateless.node.path]).toEqual([
      'Dev/OrcaSonarStatefulStack',
      'Dev/OrcaSonarStatelessStack',
    ]);
    expect([stateful.stackName, stateless.stackName]).toEqual([
      'dev-OrcaSonarStatefulStack',
      'dev-OrcaSonarStatelessStack',
    ]);
    expect([stateful.account, stateless.account]).toEqual([
      ACCOUNTS.intelligence.account,
      ACCOUNTS.intelligence.account,
    ]);
  });

  // The stateless stack reads the stateful stack's SSM parameters as it deploys.
  test('deploys the stateless stack after the stateful one', () => {
    expect(stateless.dependencies).toEqual([stateful]);
  });

  test('tags them as the pipelines do', () => {
    for (const [stack, service] of [
      [stateful, 'OrcaSonarStatefulStack'],
      [stateless, 'OrcaSonarStatelessStack'],
    ] as const) {
      expect(stack.tags.tagValues()).toEqual({
        'umccr-org:Product': 'OrcaSonar',
        'umccr-org:Creator': 'CDK',
        'umccr-org:Service': service,
        'umccr-org:Source': 'https://github.com/umccr/orcasonar',
      });
    }
  });
});
