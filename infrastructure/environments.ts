import type { Environment } from 'aws-cdk-lib';
import { ACCOUNTS } from './shared/platform';
import type { DeploymentStage } from './toolchain/deployment-pipeline';

/**
 * Account and region of each stage, and of the pipelines: all in `umccr-intelligence-prod`, so every name that must
 * be unique in an account carries the stage (`./stage/config.ts`, `./stage/constants.ts`).
 */
export const STAGE_ENVIRONMENTS: Record<DeploymentStage, Environment> = {
  dev: ACCOUNTS.intelligence,
  prod: ACCOUNTS.intelligence,
};

export const TOOLCHAIN_ENVIRONMENT: Environment = ACCOUNTS.intelligence;
