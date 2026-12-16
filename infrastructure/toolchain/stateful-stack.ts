import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { STAGE_ENVIRONMENTS } from '../environments';
import {
  getOrcaSonarStatefulStackProps,
  PIPELINE_BRANCH,
  PIPELINE_NOTIFICATIONS,
  PIPELINE_STAGES,
  stageStackName,
  STATEFUL_STACK_ID,
} from '../stage/config';
import { REPOSITORY } from '../stage/constants';
import { OrcaSonarStatefulStack, OrcaSonarStatefulStackProps } from '../stage/stateful-stack';
import { node24PartialBuildSpec } from './build-spec';
import { DeploymentPipeline } from './deployment-pipeline';

/** The stateful pipeline's name. */
export const STATEFUL_PIPELINE_NAME = 'OrcaSonarStateful';

/** Deploys OrcaSonarStatefulStack to the deployed stages: dev, then prod after approval once prod is deployed. */
export class StatefulStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new DeploymentPipeline<OrcaSonarStatefulStackProps>(this, 'DeploymentPipeline', {
      pipelineName: STATEFUL_PIPELINE_NAME,
      repository: REPOSITORY,
      branch: PIPELINE_BRANCH,
      excludedFilePaths: [
        'app/**',
        'docs/**',
        '**/*.md',
        'docs-site.yml',
        'scripts/**',
        'infrastructure/stage/stateless-stack.ts',
        'infrastructure/toolchain/stateless-stack.ts',
      ],
      stages: PIPELINE_STAGES,
      stack: OrcaSonarStatefulStack,
      stackId: STATEFUL_STACK_ID,
      // The stacks `pnpm cdk-stage` deploys by hand, so that the pipeline takes them over in place.
      stackNames: {
        dev: stageStackName('DEV', STATEFUL_STACK_ID),
        prod: stageStackName('PROD', STATEFUL_STACK_ID),
      },
      stackProps: {
        dev: getOrcaSonarStatefulStackProps('DEV'),
        prod: getOrcaSonarStatefulStackProps('PROD'),
      },
      environments: STAGE_ENVIRONMENTS,
      tags: { 'umccr-org:Product': 'OrcaSonar' },
      partialBuildSpec: node24PartialBuildSpec(),
      slackNotification: PIPELINE_NOTIFICATIONS,
      // No app tests: the stateful stack deploys no code.
      tests: { UnitIacTest: { commands: ['pnpm test'] } },
      synth: { commands: ['pnpm cdk-stateful synth'] },
    });
  }
}
