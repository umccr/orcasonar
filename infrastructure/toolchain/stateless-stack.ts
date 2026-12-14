import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { STAGE_ENVIRONMENTS } from '../environments';
import {
  getOrcaSonarStatelessStackProps,
  stageStackName,
  STATELESS_STACK_ID,
} from '../stage/config';
import { REPOSITORY } from '../stage/constants';
import { OrcaSonarStatelessStack, OrcaSonarStatelessStackProps } from '../stage/stateless-stack';
import { node24PartialBuildSpec } from './build-spec';
import { DeploymentPipeline } from './deployment-pipeline';

/** The stateless pipeline's name in the toolchain account. */
export const STATELESS_PIPELINE_NAME = 'UMCCR-OrcaSonarStateless';

/** Deploys OrcaSonarStatelessStack: dev, then prod after approval. */
export class StatelessStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new DeploymentPipeline<OrcaSonarStatelessStackProps>(this, 'DeploymentPipeline', {
      pipelineName: STATELESS_PIPELINE_NAME,
      repository: REPOSITORY,
      excludedFilePaths: [
        'docs/**',
        '**/*.md',
        'docs-site.yml',
        'scripts/**',
        'infrastructure/stage/stateful-stack.ts',
        'infrastructure/toolchain/stateful-stack.ts',
      ],
      stack: OrcaSonarStatelessStack,
      stackId: STATELESS_STACK_ID,
      // The stacks `pnpm cdk-stage` deploys by hand, so that the pipeline takes them over in place.
      stackNames: {
        dev: stageStackName('DEV', STATELESS_STACK_ID),
        prod: stageStackName('PROD', STATELESS_STACK_ID),
      },
      stackProps: {
        dev: getOrcaSonarStatelessStackProps('DEV'),
        prod: getOrcaSonarStatelessStackProps('PROD'),
      },
      environments: STAGE_ENVIRONMENTS,
      tags: { 'umccr-org:Product': 'OrcaSonar' },
      partialBuildSpec: node24PartialBuildSpec(),
      // The install step installs the whole workspace, app included.
      tests: {
        UnitIacTest: { commands: ['pnpm test'] },
        UnitAppTest: { commands: ['cd app && pnpm check && pnpm test'] },
      },
      synth: { commands: ['pnpm cdk-stateless synth'] },
    });
  }
}
