/*
 * A self-mutating CDK pipeline that deploys one stack to the dev and prod stages, prod after a manual approval, in the
 * pipeline's own account.
 *
 * Adapted from `DeploymentStackPipeline` in OrcaBus's platform-cdk-constructs
 * (https://github.com/OrcaBus/platform-cdk-constructs, packages/deployment-stack-pipeline/pipeline.ts), which fixes
 * OrcaBus names: the stage IDs `OrcaBusBeta`, `OrcaBusGamma` and `OrcaBusProd`, the stack names derived from them, the
 * `umccr-org:Product` tag and the notification rule's prefix. Here the caller names each of them. Other changes: there
 * is no gamma stage, so prod's approval opens the prod stage; the caller chooses the stages, so a pipeline can deploy
 * dev alone; the stages deploy in the pipeline's own account, so the pipeline has its own artifact bucket, encrypted
 * with the account's AWS-managed S3 key, instead of the OrcaBus shared bucket and key; the source reads a GitHub connection shared with the account; the
 * trigger uses CDK's trigger API, which checks CodePipeline's limits as the pipeline is built; and the drift check,
 * cache and asset-stripping options are left out.
 *
 * umccr/docs-platform holds an earlier copy of this file, from before OrcaSonar moved to one account for both of its
 * stages, which renamed beta to dev and gave each stage's stack its own name. docs.ccgcm.dev, which replaces
 * docs-platform's sites, does not use docs-platform's pipeline, so the two copies no longer need to stay in step.
 *
 * The original is distributed under this licence:
 *
 * MIT License
 *
 * Copyright (c) 2025 OrcaBus
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { Duration, Environment, RemovalPolicy, Stack, StackProps, Stage } from 'aws-cdk-lib';
import { SlackChannelConfiguration } from 'aws-cdk-lib/aws-chatbot';
import { BuildSpec, ComputeType, IBuildImage, LinuxArmBuildImage } from 'aws-cdk-lib/aws-codebuild';
import {
  IStage,
  Pipeline,
  PipelineNotificationEvents,
  PipelineType,
  ProviderType,
} from 'aws-cdk-lib/aws-codepipeline';
import { ManualApprovalAction } from 'aws-cdk-lib/aws-codepipeline-actions';
import { DetailType } from 'aws-cdk-lib/aws-codestarnotifications';
import { IRole, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import {
  CodeBuildStep,
  CodePipeline,
  CodePipelineActionFactoryResult,
  CodePipelineSource,
  ICodePipelineActionFactory,
  ProduceActionOptions,
  Step,
} from 'aws-cdk-lib/pipelines';
import { Construct } from 'constructs';

/** The stages a pipeline deploys to, in order. Prod starts with an approval. */
export const DEPLOYMENT_STAGES = ['dev', 'prod'] as const;
export type DeploymentStage = (typeof DEPLOYMENT_STAGES)[number];

/** Each stage's ID: the name of its stage in the pipeline, and its part of the stack's construct path. */
export const DEPLOYMENT_STAGE_IDS: Record<DeploymentStage, string> = {
  dev: 'Dev',
  prod: 'Prod',
};

/** The approval that opens the prod stage. */
export const PROMOTE_TO_PROD = 'PromoteToProd';

/**
 * CodePipeline accepts at most this many patterns in each include or exclude list of a trigger filter. CDK's trigger
 * API refuses a longer list when the pipeline is built, rather than when CloudFormation creates it.
 */
export const MAX_TRIGGER_FILE_PATHS = 8;

/**
 * The SSM parameter that holds the CodeConnections connection to a GitHub organisation, such as
 * `/github-connections/umccr/arn`. umccr/infrastructure-unimelb's `github-connections` units write one for each
 * organisation, in each account that UniMelb's toolchain account shares its connections with.
 */
export const githubConnectionParameter = (repository: string): string =>
  `/github-connections/${repository.split('/')[0]!.toLowerCase()}/arn`;

/** The alerts Slack channel's AWS Chatbot configuration, an SSM parameter in the pipeline's account. */
const SLACK_CHANNEL_PARAMETER = '/chatbot_arn/slack/alerts-build';

/** The partial buildspec of every CodeBuild step that names none: Node.js 22. */
export const DEFAULT_PARTIAL_BUILD_SPEC: Record<string, unknown> = {
  version: '0.2',
  phases: { install: { 'runtime-versions': { nodejs: '22.x' } } },
};

/** The install commands of a step that names none. */
export const DEFAULT_INSTALL_COMMANDS = [
  'npm install --global corepack@latest',
  'corepack enable',
  'node -v',
  'corepack --version',
  'pnpm install --frozen-lockfile --ignore-scripts',
];

export interface BuildStepProps {
  /** The step's commands, run from the repository root. */
  readonly commands: string[];
  /** @default DEFAULT_INSTALL_COMMANDS */
  readonly installCommands?: string[];
  /** @default the pipeline's `partialBuildSpec` */
  readonly partialBuildSpec?: Record<string, unknown>;
  /** Permissions the step's role needs beyond reading the source. */
  readonly rolePolicyStatements?: PolicyStatement[];
}

export interface SynthStepProps extends BuildStepProps {
  /** Where `cdk synth` writes the cloud assembly. @default 'cdk.out' */
  readonly primaryOutputDirectory?: string;
}

/** A stack class whose constructor takes its props third, as CDK stacks do. */
export type StackClass<P extends StackProps> = new (
  scope: Construct,
  id: string,
  props: P
) => Stack;

/** The stack props the pipeline sets itself, the same way in every stage. */
export type PipelineStackProps = 'env' | 'stackName' | 'tags';

export interface DeploymentPipelineProps<P extends StackProps> {
  /** The CodePipeline's name. Its Slack notification rule has the same name. */
  readonly pipelineName: string;
  /** The GitHub repository, `owner/name`, cloned through its organisation's connection ({@link githubConnectionParameter}). */
  readonly repository: string;
  /** The branch the pipeline builds. @default 'main' */
  readonly branch?: string;
  /** Changed files that start the pipeline, as glob patterns; at most 8. @default every change */
  readonly includedFilePaths?: string[];
  /** Changed files that do not, even where an include matches; at most 8. An exclude wins over an include. */
  readonly excludedFilePaths?: string[];
  /** The stack each stage deploys. */
  readonly stack: StackClass<P>;
  /**
   * The stages to deploy, in the order of {@link DEPLOYMENT_STAGES}: a stage left out gets no pipeline stage and no
   * stack, and without prod there is no approval. @default DEPLOYMENT_STAGES
   */
  readonly stages?: readonly DeploymentStage[];
  /** The stack's construct ID in each stage, such as `DocsHostingStack`; also its `umccr-org:Service` tag. */
  readonly stackId: string;
  /** The stack's CloudFormation name in each stage: different names, where stages share an account. */
  readonly stackNames: Record<DeploymentStage, string>;
  /** Each stage's stack props, apart from `env`, `stackName` and `tags`, which the pipeline sets. */
  readonly stackProps: Record<DeploymentStage, Omit<P, PipelineStackProps>>;
  /** Each stage's account and region: the pipeline's own account. */
  readonly environments: Record<DeploymentStage, Environment>;
  /**
   * The stack's tags in every stage, such as `umccr-org:Product`. The pipeline adds `umccr-org:Creator`,
   * `umccr-org:Service` and `umccr-org:Source`; a tag given here wins.
   */
  readonly tags: Record<string, string>;
  /** Steps that must pass before synth, such as unit tests, by step name. They run in parallel. */
  readonly tests: Record<string, BuildStepProps>;
  /** The synth step, which installs the app and runs `cdk synth`. */
  readonly synth: SynthStepProps;
  /** The partial buildspec of every step that names none. @default DEFAULT_PARTIAL_BUILD_SPEC */
  readonly partialBuildSpec?: Record<string, unknown>;
  /** @default LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_3_0 */
  readonly buildImage?: IBuildImage;
  /**
   * How long the approval before prod waits. It then fails, so the run ends and does not hold back newer ones.
   * @default 60 minutes
   */
  readonly approvalTimeout?: Duration;
  /**
   * Post to the alerts Slack channel. Off, the pipeline reads no `/chatbot_arn/…` parameter, so it needs no Slack
   * channel in its account. @default true
   */
  readonly slackNotification?: boolean;
  /** The events posted to Slack. @default failed runs */
  readonly notificationEvents?: PipelineNotificationEvents[];
}

/**
 * A self-mutating pipeline that deploys {@link DeploymentPipelineProps.stack} to dev, then, after the `PromoteToProd`
 * approval, prod. Tests run in parallel before synth; failed runs post to the alerts Slack channel.
 *
 * Needs, in the pipeline's account: the CDK bootstrap; the repository organisation's connection parameter
 * ({@link githubConnectionParameter}); and, with Slack notifications on, `/chatbot_arn/slack/alerts-build`.
 */
export class DeploymentPipeline<P extends StackProps> extends Construct {
  /** The CodePipeline. */
  readonly pipeline: Pipeline;
  /** The stack each deployed stage deploys. */
  readonly stacks: Partial<Record<DeploymentStage, Stack>>;

  constructor(scope: Construct, id: string, props: DeploymentPipelineProps<P>) {
    super(scope, id);
    const branch = props.branch ?? 'main';
    const deployed = DEPLOYMENT_STAGES.filter((stage) =>
      (props.stages ?? DEPLOYMENT_STAGES).includes(stage)
    );
    if (deployed.length === 0) {
      throw new Error(
        `${props.pipelineName} deploys no stage: give at least one of ${DEPLOYMENT_STAGES.join(', ')}`
      );
    }
    // An empty list means no filter: CodePipeline wants at least one pattern in a list it is given.
    const includedFilePaths = props.includedFilePaths?.length ? props.includedFilePaths : undefined;
    const excludedFilePaths = props.excludedFilePaths?.length ? props.excludedFilePaths : undefined;

    const connectionArn = StringParameter.valueForStringParameter(
      this,
      githubConnectionParameter(props.repository)
    );
    const source = CodePipelineSource.connection(props.repository, branch, {
      connectionArn,
      triggerOnPush: true,
    });

    this.pipeline = new Pipeline(this, 'Pipeline', {
      pipelineName: props.pipelineName,
      pipelineType: PipelineType.V2,
      // The stages deploy in this account, so its own deploy role reads the artifacts: the account's AWS-managed S3 key
      // (`aws/s3`) is enough, and saves a customer-managed key per pipeline. A stage in another account would need one.
      crossAccountKeys: false,
      // Otherwise the self-update cancels the run it is part of:
      // https://stackoverflow.com/questions/75701776/updatepipeline-stage-in-cdk-pipeline-is-cancelled
      restartExecutionOnUpdate: true,
    });
    // CDK retains the artifact bucket it creates, even when the stack's first create rolls back.
    this.pipeline.artifactBucket.applyRemovalPolicy(RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE);

    const buildStep = (stepId: string, step: SynthStepProps): CodeBuildStep =>
      new CodeBuildStep(stepId, {
        input: source,
        installCommands: step.installCommands ?? DEFAULT_INSTALL_COMMANDS,
        commands: step.commands,
        primaryOutputDirectory: step.primaryOutputDirectory,
        // A copy: CodeBuild steps may add to their buildspec.
        partialBuildSpec: BuildSpec.fromObject(
          JSON.parse(
            JSON.stringify(
              step.partialBuildSpec ?? props.partialBuildSpec ?? DEFAULT_PARTIAL_BUILD_SPEC
            )
          ) as Record<string, unknown>
        ),
        rolePolicyStatements: step.rolePolicyStatements,
      });

    const synth = buildStep('Synth', { primaryOutputDirectory: 'cdk.out', ...props.synth });
    for (const [stepId, test] of Object.entries(props.tests)) {
      synth.addStepDependency(buildStep(stepId, test));
    }

    const cdkPipeline = new CodePipeline(this, 'CdkPipeline', {
      codePipeline: this.pipeline,
      synth,
      selfMutation: true,
      codeBuildDefaults: {
        buildEnvironment: {
          computeType: ComputeType.LARGE,
          buildImage: props.buildImage ?? LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_3_0,
          environmentVariables: { NODE_OPTIONS: { value: '--max-old-space-size=8192' } },
        },
      },
    });

    const tags = {
      'umccr-org:Creator': 'CDK',
      'umccr-org:Service': props.stackId,
      'umccr-org:Source':
        branch === 'main'
          ? `https://github.com/${props.repository}`
          : `https://github.com/${props.repository}/tree/${branch}`,
      ...props.tags,
    };
    const stacks: Partial<Record<DeploymentStage, Stack>> = {};
    for (const stageName of deployed) {
      const env = props.environments[stageName];
      const stage = new Stage(this, DEPLOYMENT_STAGE_IDS[stageName], { env });
      // The stage's props first, so the pipeline's environment, name and tags always apply.
      stacks[stageName] = new props.stack(stage, props.stackId, {
        ...props.stackProps[stageName],
        env,
        stackName: props.stackNames[stageName],
        tags,
      } as unknown as P);
      // The approval is prod's first action, so a timed-out approval fails prod rather than dev.
      cdkPipeline.addStage(
        stage,
        stageName === 'prod'
          ? {
              pre: [
                new ApprovalStep(PROMOTE_TO_PROD, props.approvalTimeout ?? Duration.minutes(60)),
              ],
            }
          : undefined
      );
    }
    this.stacks = stacks;

    cdkPipeline.buildPipeline();

    // CDK grants the source only `codestar-connections:UseConnection`. A connection created since CodeConnections
    // replaced CodeStar Connections, as the shared ones were, has a `codeconnections` ARN, and AWS's guide to shared
    // connections grants `codeconnections:UseConnection`; with both, either prefix works.
    const sourceAction = this.pipeline.stages[0]!.actions[0]!;
    const sourceRole = this.pipeline.node
      .findChild(this.pipeline.stages[0]!.stageName)
      .node.findChild(sourceAction.actionProperties.actionName)
      .node.findChild('CodePipelineActionRole') as IRole;
    sourceRole.addToPrincipalPolicy(
      new PolicyStatement({
        actions: ['codeconnections:UseConnection'],
        resources: [connectionArn],
      })
    );

    if (includedFilePaths || excludedFilePaths) {
      this.pipeline.addTrigger({
        providerType: ProviderType.CODE_STAR_SOURCE_CONNECTION,
        gitConfiguration: {
          sourceAction,
          pushFilter: [
            {
              branchesIncludes: [branch],
              filePathsIncludes: includedFilePaths,
              filePathsExcludes: excludedFilePaths,
            },
          ],
        },
      });
    }

    if (props.slackNotification ?? true) {
      const slack = SlackChannelConfiguration.fromSlackChannelConfigurationArn(
        this,
        'SlackChannel',
        StringParameter.valueForStringParameter(this, SLACK_CHANNEL_PARAMETER)
      );
      this.pipeline.notifyOn('SlackNotification', slack, {
        events: props.notificationEvents ?? [PipelineNotificationEvents.PIPELINE_EXECUTION_FAILED],
        detailType: DetailType.FULL,
        notificationRuleName: props.pipelineName,
      });
    }
  }
}

/**
 * A manual approval that times out. CDK Pipelines' own `ManualApprovalStep` cannot set a timeout, so this produces the
 * action itself, at the run order CDK Pipelines gives it.
 */
class ApprovalStep extends Step implements ICodePipelineActionFactory {
  constructor(
    id: string,
    private readonly timeout: Duration
  ) {
    super(id);
  }

  produceAction(stage: IStage, options: ProduceActionOptions): CodePipelineActionFactoryResult {
    stage.addAction(
      new ManualApprovalAction({
        actionName: options.actionName,
        runOrder: options.runOrder,
        timeout: this.timeout,
      })
    );
    return { runOrdersConsumed: 1 };
  }
}
