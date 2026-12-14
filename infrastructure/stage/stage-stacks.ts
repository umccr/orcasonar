import { App, Stage } from 'aws-cdk-lib';
import { STAGE_ENVIRONMENTS } from '../environments';
import { DEPLOYMENT_STAGE_IDS } from '../toolchain/deployment-pipeline';
import {
  getOrcaSonarStatefulStackProps,
  getOrcaSonarStatelessStackProps,
  OrcaSonarStage,
  STAGE_SLUG,
  stageStackName,
  STATEFUL_STACK_ID,
  STATELESS_STACK_ID,
} from './config';
import { REPOSITORY } from './constants';
import { OrcaSonarStatefulStack } from './stateful-stack';
import { OrcaSonarStatelessStack } from './stateless-stack';

/** The tags the pipelines give a stage stack (`../toolchain/deployment-pipeline.ts`), so they take it over unchanged. */
const stackTags = (stackId: string): Record<string, string> => ({
  'umccr-org:Product': 'OrcaSonar',
  'umccr-org:Creator': 'CDK',
  'umccr-org:Service': stackId,
  'umccr-org:Source': `https://github.com/${REPOSITORY}`,
});

/**
 * A stage's two stacks, without a pipeline, for `pnpm cdk-stage deploy`: `Dev/OrcaSonarStatefulStack` and
 * `Dev/OrcaSonarStatelessStack`. They carry the names, environment and tags the pipelines give the same stacks, so
 * that the pipelines later update them in place. The stateless stack depends on the stateful one, whose SSM
 * parameters it reads as it deploys, so `cdk deploy 'Dev/*'` deploys them in order.
 */
export const addStageStacks = (app: App, stage: OrcaSonarStage) => {
  const env = STAGE_ENVIRONMENTS[STAGE_SLUG[stage]];
  const scope = new Stage(app, DEPLOYMENT_STAGE_IDS[STAGE_SLUG[stage]], { env });
  const stateful = new OrcaSonarStatefulStack(scope, STATEFUL_STACK_ID, {
    ...getOrcaSonarStatefulStackProps(stage),
    env,
    stackName: stageStackName(stage, STATEFUL_STACK_ID),
    tags: stackTags(STATEFUL_STACK_ID),
  });
  const stateless = new OrcaSonarStatelessStack(scope, STATELESS_STACK_ID, {
    ...getOrcaSonarStatelessStackProps(stage),
    env,
    stackName: stageStackName(stage, STATELESS_STACK_ID),
    tags: stackTags(STATELESS_STACK_ID),
  });
  stateless.addStackDependency(stateful);
  return { stage: scope, stateful, stateless };
};
