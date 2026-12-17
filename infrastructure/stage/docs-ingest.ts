import { Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import {
  BuildEnvironmentVariableType,
  BuildSpec,
  ComputeType,
  LinuxBuildImage,
  PipelineProject,
  Project,
} from 'aws-cdk-lib/aws-codebuild';
import {
  Artifact,
  ExecutionMode,
  Pipeline,
  PipelineType,
  Variable,
} from 'aws-cdk-lib/aws-codepipeline';
import { CodeBuildAction, S3SourceAction, S3Trigger } from 'aws-cdk-lib/aws-codepipeline-actions';
import { ITable } from 'aws-cdk-lib/aws-dynamodb';
import { EventBus, Rule } from 'aws-cdk-lib/aws-events';
import { LambdaFunction } from 'aws-cdk-lib/aws-events-targets';
import {
  AccountPrincipal,
  ArnPrincipal,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from 'aws-cdk-lib/aws-iam';
import { Key } from 'aws-cdk-lib/aws-kms';
import { IFunction } from 'aws-cdk-lib/aws-lambda';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { BlockPublicAccess, Bucket, BucketEncryption, IBucket } from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { DOCS_PREFIX } from './constants';

/**
 * The announcement umccr/frontend-unimelb's `DocsSites` pipeline sends once a release's publish step has run. Keep in
 * step with `PUBLISHED_SOURCE` and `PUBLISHED_DETAIL_TYPE` in `app/src/services/docs-ingest.ts`, and with the
 * frontend, which sends it.
 */
export const DOCS_PUBLISHED_SOURCE = 'ccgcm.docs';
export const DOCS_PUBLISHED_DETAIL_TYPE = 'Docs Site Published';

/** The stage's event bus, which the frontend's forwarding rule names by its ARN: fixed once the frontend uses it. */
export const docsBusName = (stageSlug: string): string => `orcasonar-docs-${stageSlug}`;

/** The pipeline's name, which the fetch build starts it by. */
export const docsIngestPipelineName = (stageSlug: string): string =>
  `OrcaSonarDocsIngest-${stageSlug}`;

/** The fetch build's name, which the dispatch function starts it by. */
export const docsFetchProjectName = (stageSlug: string): string =>
  `orcasonar-docs-fetch-${stageSlug}`;

/** The pipeline's two builds, named so that their logs are `/aws/codebuild/<name>`, as the fetch build's are. */
export const docsExportProjectName = (stageSlug: string): string =>
  `orcasonar-docs-export-${stageSlug}`;
export const docsIngestProjectName = (stageSlug: string): string =>
  `orcasonar-docs-ingest-${stageSlug}`;

/** Name of the S3 source action, which the fetch build's source revision override refers to. */
export const DOCS_INGEST_SOURCE_ACTION_NAME = 'Source';

/**
 * Variables every run carries, set by the fetch build from the announcement. None has a default, so a run started
 * without them fails at once instead of ingesting the wrong site. Keep in step with `FETCH_VARIABLES` in
 * `app/src/aws/codebuild.ts`.
 */
export const DOCS_INGEST_PIPELINE_VARIABLES = {
  SLUG: 'the site, from OrcaSonar’s list of indexed sites',
  REPO: 'GitHub owner/repo the commit came from',
  COMMIT: 'the published commit',
  RELEASE: "the site's release number on the docs site",
  CONFIG_PATH: "path of the site's settings, its docs-site.yml",
  TOOLKIT_REF: 'docs-toolkit release tag or full commit that exports the documents (never latest)',
} as const;

/** The one variable with a default: set it to 1 on a run started by hand, to let a restructure delete its pages. */
export const ALLOW_MASS_DELETE_VARIABLE = 'ALLOW_MASS_DELETE';

const TOOLKIT_REPOSITORY = 'https://github.com/umccr/docs-toolkit.git';

/** A site slug, as the dispatch function checks it: the only part of the run that names a path in the bucket. */
const REFUSE_UNSAFE_SLUG =
  '[[ "$SLUG" =~ ^[a-z0-9-]+$ ]] || { echo "SLUG \'$SLUG\' is not a site slug"; exit 1; }';

/**
 * Stops a run whose `TOOLKIT_REF` is not a release tag or a full commit, as umccr/frontend-unimelb's site pipeline
 * does: the documents are exported with the toolkit that built the pages, and `latest` could name another by the time
 * the run starts. The dispatch function refuses an unpinned ref first; this catches a run started by hand.
 */
export const REFUSE_UNPINNED_TOOLKIT_REF =
  '[[ "$TOOLKIT_REF" =~ ^(v[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.]+)?|[0-9a-f]{40})$ ]] || ' +
  '{ echo "TOOLKIT_REF \'$TOOLKIT_REF\' is not a docs-toolkit release tag or full commit"; exit 1; }';

/**
 * Installs the toolkit cloned into `$TOOLKIT_DIR`, a `v1.0.0` or later release, and puts `umccr-docs` in
 * `$TOOLKIT_BIN`, which is on the path, exactly as umccr/frontend-unimelb's site pipeline does. Corepack runs the pnpm
 * the release names, which installs its `pnpm-lock.yaml`, frozen; `umccr-docs` runs the release's `scripts/cli.ts`.
 * An install that fails stops the build there, rather than at the first `umccr-docs` command.
 */
export const INSTALL_TOOLKIT_RELEASE = [
  'if [ ! -f "$TOOLKIT_DIR/pnpm-lock.yaml" ]; then',
  '  echo "docs-toolkit at $TOOLKIT_REF has no pnpm-lock.yaml: it is older than v1.0.0, the first release this pipeline installs"',
  '  exit 1',
  'fi',
  'export COREPACK_ENABLE_DOWNLOAD_PROMPT=0',
  '(cd "$TOOLKIT_DIR" && corepack pnpm install --frozen-lockfile --reporter=append-only) ||',
  '  { echo "Could not install docs-toolkit $TOOLKIT_REF from its pnpm-lock.yaml"; exit 1; }',
  `printf '#!/bin/sh\\nexec node %s/scripts/cli.ts "$@"\\n' "$TOOLKIT_DIR" > "$TOOLKIT_BIN/umccr-docs"`,
  'chmod +x "$TOOLKIT_BIN/umccr-docs"',
].join('\n');

/** Install the toolkit at `TOOLKIT_REF`. docs-toolkit is public: the clone needs no credentials. */
const INSTALL_TOOLKIT = [
  REFUSE_UNPINNED_TOOLKIT_REF,
  `git clone --quiet ${TOOLKIT_REPOSITORY} "$TOOLKIT_DIR"`,
  'git -C "$TOOLKIT_DIR" checkout --quiet "$TOOLKIT_REF" || { echo "docs-toolkit has no ref $TOOLKIT_REF"; exit 1; }',
  INSTALL_TOOLKIT_RELEASE,
  'umccr-docs --version',
];

/** Where the toolkit is cloned, and where `umccr-docs` goes: a folder on CodeBuild's path. */
const TOOLKIT_VARIABLES = { TOOLKIT_DIR: '/tmp/docs-toolkit', TOOLKIT_BIN: '/usr/local/bin' };

/** Where Export writes the documents, under the source's folder; its artifact holds this folder only. */
const KB_DIR = 'out/kb';

/**
 * Points every link to docs.umccr.org in `$KB_DIR`, in the documents and in their metadata's `url`, at
 * `$SITE_ORIGIN`, the stage's docs site, which serves the same paths, then checks none is left. The toolkit's export
 * cannot be told another origin yet. The same rewrite as `scripts/ingest-docs.sh`: the origin as a whole host, so
 * `https://docs.umccr.org.au` is left alone. Perl reads the origin from its environment, never from its program text.
 */
export const REWRITE_TOOLKIT_LINKS = [
  'find "$KB_DIR" -type f -exec perl -pi -e \'s{https://docs\\.umccr\\.org(?![\\w.-])}{$ENV{SITE_ORIGIN}}g\' {} +',
  'left="$(grep -rlE \'https://docs\\.umccr\\.org([^A-Za-z0-9_.-]|$)\' "$KB_DIR" || true)"',
  '[ -z "$left" ] || { echo "Links to https://docs.umccr.org are left after the rewrite: $left"; exit 1; }',
].join('\n');

/**
 * Exports the release's pages as documents with the toolkit's `export-kb`, from the source's root, which the toolkit
 * takes as the repository, refuses an export with no documents, and points their links at the stage's docs site.
 */
export const EXPORT_COMMAND = [
  'set -euo pipefail',
  REFUSE_UNSAFE_SLUG,
  `export KB_DIR=${KB_DIR}`,
  'umccr-docs export-kb --config "$CONFIG_PATH" --slug "$SLUG" --out "$KB_DIR" --commit "$COMMIT"',
  'documents="$(find "$KB_DIR" -type f -name \'*.md\' | wc -l | tr -d \' \')"',
  '[ "$documents" -gt 0 ] || { echo "The $SLUG export has no documents: refusing to ingest it"; exit 1; }',
  REWRITE_TOOLKIT_LINKS,
  'echo "$SLUG: $documents documents from $REPO $COMMIT, links pointed at $SITE_ORIGIN"',
].join('\n');

/**
 * Records the run's release as the newest written for its site, unless a newer one was: runs go one at a time, but in
 * the order their fetch builds finished, so an older release can follow a newer one. `superseded` is 1 then. Release 0,
 * a run started by hand, is written whatever was written before, and records nothing. The record is the table's item
 * with `pk` `ingest` and `sk` `written#<slug>`, beside the dispatch function's `release#<slug>`.
 */
export const CLAIM_RELEASE = [
  'superseded=0',
  'if [ "$RELEASE" = 0 ]; then',
  '  echo "Release 0, a run started by hand: written without checking for a newer release"',
  'else',
  `  [[ "$RELEASE" =~ ^[1-9][0-9]{0,15}$ ]] || { echo "RELEASE '$RELEASE' is not a release number"; exit 1; }`,
  `  [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || { echo "COMMIT '$COMMIT' is not a full commit"; exit 1; }`,
  `  key="$(printf '{"pk":{"S":"ingest"},"sk":{"S":"written#%s"}}' "$SLUG")"`,
  `  values="$(printf '{":release":{"N":"%s"},":commit":{"S":"%s"},":at":{"S":"%s"}}' "$RELEASE" "$COMMIT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)")"`,
  '  if ! claimed="$(aws dynamodb update-item --table-name "$TABLE_NAME" --key "$key" \\',
  "      --update-expression 'SET #release = :release, #commit = :commit, #at = :at' \\",
  "      --condition-expression 'attribute_not_exists(#release) OR #release <= :release' \\",
  `      --expression-attribute-names '{"#release":"release","#commit":"commit","#at":"at"}' \\`,
  '      --expression-attribute-values "$values" 2>&1)"; then',
  '    [[ "$claimed" == *ConditionalCheckFailedException* ]] ||',
  '      { echo "Cannot check release $RELEASE of $SLUG against the newest written ($claimed)"; exit 1; }',
  '    superseded=1',
  '  fi',
  'fi',
];

/**
 * Mirrors the export into `docs/<slug>/` of the ingest bucket: uploads every document and metadata file, and deletes
 * what the export no longer has, so a page removed from the site leaves the index too. As `scripts/ingest-docs.sh`
 * and the toolkit's own publish, it refuses to delete more than half of what is there unless the run's
 * `ALLOW_MASS_DELETE` is 1. The objects are counted as JSON, which the CLI answers for every page at once: as text, it
 * would answer one count per page of 1,000.
 */
const WRITE_RELEASE = [
  'prefix="docs/$SLUG/"',
  'remote="$(aws s3api list-objects-v2 --bucket "$INGEST_BUCKET" --prefix "$prefix" \\',
  "  --query 'length(Contents || `[]`)' --output json)\"",
  '[[ "$remote" =~ ^[0-9]+$ ]] || { echo "Cannot count the objects under s3://$INGEST_BUCKET/$prefix ($remote)"; exit 1; }',
  'plan="$(aws s3 sync . "s3://$INGEST_BUCKET/$prefix" --delete --dryrun --no-progress)"',
  'deletes="$(printf \'%s\\n\' "$plan" | grep -c \'^(dryrun) delete: \' || true)"',
  'echo "$SLUG: $documents documents; $remote objects under $prefix, $deletes to delete"',
  'if [ "$remote" -gt 0 ] && [ $((deletes * 2)) -gt "$remote" ] && [ "${ALLOW_MASS_DELETE:-}" != 1 ]; then',
  '  echo "Ingesting $SLUG would delete $deletes of the $remote objects under $prefix. If that is intended (a restructure), start the pipeline with this run\'s variables, ALLOW_MASS_DELETE=1 and the source key sources/$SLUG/$COMMIT.zip"',
  '  exit 1',
  'fi',
  'aws s3 sync . "s3://$INGEST_BUCKET/$prefix" --delete --no-progress',
  'echo "Written: OrcaSonar\'s schedule starts an ingestion job within 15 minutes"',
];

/**
 * Ingest: refuses an empty export, skips a release older than the newest written (`CLAIM_RELEASE`), then writes it
 * (`WRITE_RELEASE`). Nothing here starts an ingestion job: each object written or deleted under `docs/` marks the index
 * stale, and the stateless stack's schedule starts one within 15 minutes.
 */
export const INGEST_COMMAND = [
  'set -euo pipefail',
  'case "${ALLOW_MASS_DELETE:-}" in',
  "  '' | 0 | 1) ;;",
  '  *) echo "ALLOW_MASS_DELETE must be 1, 0 or empty, not \'$ALLOW_MASS_DELETE\'"; exit 1 ;;',
  'esac',
  REFUSE_UNSAFE_SLUG,
  "documents=\"$(find . -type f -name '*.md' | wc -l | tr -d ' ')\"",
  '[ "$documents" -gt 0 ] || { echo "The export has no documents: refusing to empty docs/$SLUG/"; exit 1; }',
  ...CLAIM_RELEASE,
  'if [ "$superseded" = 1 ]; then',
  '  echo "$SLUG: release $RELEASE is older than the newest release written: nothing written"',
  'else',
  ...WRITE_RELEASE.map((line) => `  ${line}`),
  'fi',
].join('\n');

/**
 * Stops the fetch build when the checkout has a symlink leading out of it or into its `.git`, before anything reads
 * through one, as umccr/frontend-unimelb's fetch build does. A link `realpath` cannot resolve counts as leading out.
 */
export const REFUSE_ESCAPING_SYMLINKS = [
  'root="$(pwd -P)"',
  'escaping=0',
  'while IFS= read -r -d "" link; do',
  '  target="$(realpath -q -- "$link")" || target=""',
  '  case "$target" in',
  '    "$root/.git" | "$root/.git/"*) ;;',
  '    "$root" | "$root/"*) continue ;;',
  '  esac',
  '  echo "$link is a symlink leading outside the repository or into .git"',
  '  escaping=1',
  'done < <(find . -path ./.git -prune -o -type l -print0)',
  'if [ "$escaping" != 0 ]; then echo "Remove or fix the symlinks above: they are never ingested"; exit 1; fi',
];

/**
 * The fetch build's buildspec. The dispatch function passes it with every start (as a buildspec override), with the
 * repository, the commit and the run's variables: with its source replaced by the repository, the project would
 * otherwise run the repository's own `buildspec.yml`, with this project's role.
 *
 * It zips the checkout without `.git` to `sources/<slug>/<commit>.zip`, kept 30 days, and starts the ingest pipeline
 * on exactly that object. Symlinks are stored as links (`zip -y`). The start request is written as JSON by Python in
 * isolated mode (`-I`): the working directory is the site's checkout, and a module there such as `json.py` must not
 * run with this role.
 */
export const fetchBuildSpec = (): Record<string, unknown> => ({
  version: '0.2',
  env: { shell: 'bash' },
  phases: {
    build: {
      commands: [
        [
          'set -euo pipefail',
          REFUSE_UNSAFE_SLUG,
          'export KEY="sources/$SLUG/$COMMIT.zip"',
          ...REFUSE_ESCAPING_SYMLINKS,
          "zip -q -r -X -y /tmp/source.zip . -x '.git/*'",
          'aws s3 cp --only-show-errors /tmp/source.zip "s3://$SOURCE_BUCKET/$KEY"',
          "python3 -I - > /tmp/start.json <<'PY'",
          'import json, os',
          `names = ${JSON.stringify(Object.keys(DOCS_INGEST_PIPELINE_VARIABLES))}`,
          'print(json.dumps({',
          '    "name": os.environ["PIPELINE_NAME"],',
          '    "variables": [{"name": n, "value": os.environ[n]} for n in names],',
          '    "sourceRevisions": [{',
          '        "actionName": os.environ["SOURCE_ACTION"],',
          '        "revisionType": "S3_OBJECT_KEY",',
          '        "revisionValue": os.environ["KEY"],',
          '    }],',
          '}))',
          'PY',
          'aws codepipeline start-pipeline-execution --cli-input-json file:///tmp/start.json',
        ].join('\n'),
      ],
    },
  },
});

export interface DocsIngestProps {
  /** `dev` or `prod`, in every name: both stages share an account. */
  readonly stageSlug: string;
  /** The stage's docs site, where the export's links are pointed. */
  readonly siteOrigin: string;
  /** The frontend account, the only one whose announcements the bus accepts. */
  readonly publisherAccount: string;
  /** The umccr organisation's GitHub connection, shared by the toolchain account (`/github-connections/umccr/arn`). */
  readonly connectionArn: string;
  /** The ingest bucket, and the Sonar key it and the table are encrypted with. */
  readonly ingestBucket: IBucket;
  readonly keyArn: string;
  /** The table, where the dispatch function and Ingest keep the newest release of each site, under `pk` `ingest`. */
  readonly table: ITable;
  /** The dispatch function, which the bus's rule invokes; it gets the grants to start the fetch build here. */
  readonly dispatchFunction: IFunction;
  /** How long the builds' logs are kept, as the stack's other logs. */
  readonly logRetention: RetentionDays;
}

/**
 * Updates of the table's `pk` `ingest` items only, with the table's key through DynamoDB only: the table also holds the
 * spend counters and the audit log.
 */
const ingestItemStatements = (table: ITable, keyArn: string, region: string): PolicyStatement[] => [
  new PolicyStatement({
    actions: ['dynamodb:UpdateItem'],
    resources: [table.tableArn],
    conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['ingest'] } },
  }),
  new PolicyStatement({
    actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*'],
    resources: [keyArn],
    conditions: { StringEquals: { 'kms:ViaService': `dynamodb.${region}.amazonaws.com` } },
  }),
];

/**
 * OrcaSonar's docs ingest pipeline: each release of an indexed site that umccr/frontend-unimelb publishes reaches the
 * index, without anyone running `make ingest-dev`.
 *
 *   frontend DocsSites ─▶ orcasonar-docs-<stage> bus ─▶ dispatch function ─▶ fetch build ─▶ source bucket
 *   (announces a published release)  (frontend account only)   (checks, guards)    (clones the commit)
 *     ─▶ OrcaSonarDocsIngest-<stage>: Source ─▶ Export (read-only) ─▶ Ingest (docs/<slug>/ only)
 *     ─▶ the existing DocsChangedRule marks the index stale ─▶ the schedule starts a job within 15 minutes
 *
 * The frontend only announces, after its publish step ran: no frontend role can touch the index, and nothing here
 * touches the frontend. The pipeline clones the release's commit itself, through the shared connection, so it can be
 * run without the frontend too. Runs go one at a time, and Ingest skips a release older than the newest it wrote.
 * Export has no write access to anything but the pipeline's artifacts, so repository content never runs with the right
 * to write the index; Ingest may write under `docs/` only, through IAM in this account, which the Sonar key's default
 * policy and the bucket's policy leave to IAM.
 *
 * The source and artifact buckets hold only the last 30 days' release files: a site repository's checkout, which can
 * be private, and its documents. They have a key of their own, so the builds that read them hold no key to anything
 * else. Working storage, like any pipeline's artifacts, so they live here rather than in the stateful stack.
 */
export class DocsIngest extends Construct {
  readonly bus: EventBus;
  readonly key: Key;
  readonly sourceBucket: Bucket;
  readonly artifactBucket: Bucket;
  readonly fetchProject: Project;
  readonly pipeline: Pipeline;
  readonly ingestRole: Role;

  constructor(scope: Construct, id: string, props: DocsIngestProps) {
    super(scope, id);

    this.bus = new EventBus(this, 'Bus', {
      eventBusName: docsBusName(props.stageSlug),
      description: 'OrcaSonar: docs site releases announced by umccr/frontend-unimelb',
    });
    // The frontend account, and its announcements only: its forwarding rule's role sends them.
    this.bus.addToResourcePolicy(
      new PolicyStatement({
        sid: 'DocsReleasesFromTheFrontendAccount',
        principals: [new AccountPrincipal(props.publisherAccount)],
        actions: ['events:PutEvents'],
        resources: [this.bus.eventBusArn],
        conditions: {
          StringEquals: {
            'events:source': DOCS_PUBLISHED_SOURCE,
            'events:detail-type': DOCS_PUBLISHED_DETAIL_TYPE,
          },
        },
      })
    );
    new Rule(this, 'AnnouncementRule', {
      eventBus: this.bus,
      description: `OrcaSonar: a docs site release published to the ${props.stageSlug} docs site`,
      eventPattern: {
        account: [props.publisherAccount],
        source: [DOCS_PUBLISHED_SOURCE],
        detailType: [DOCS_PUBLISHED_DETAIL_TYPE],
        detail: { stage: [props.stageSlug] },
      },
      targets: [new LambdaFunction(props.dispatchFunction)],
    });

    // Release files' own key. Kept with the buckets, whose objects it decrypts; a failed first create removes it.
    this.key = new Key(this, 'Key', {
      description: `OrcaSonar docs ingest (${props.stageSlug}): release checkouts and documents`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });

    // One zip per release. Versioned, because CodePipeline's S3 source requires it; 30 days is enough to re-run any
    // recent release from exactly the same files.
    this.sourceBucket = new Bucket(this, 'SourceBucket', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.KMS,
      encryptionKey: this.key,
      bucketKeyEnabled: true,
      enforceSSL: true,
      versioned: true,
      lifecycleRules: [
        {
          prefix: 'sources/',
          expiration: Duration.days(30),
          noncurrentVersionExpiration: Duration.days(1),
        },
        { abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
      // Expiry empties it; deleting the stack must not fail on, or take, a run's files. A failed first create still
      // removes it, rather than leaving an orphan.
      removalPolicy: RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });

    // Each run's Source and Documents, for 30 days, like the sources they come from: long enough to retry a run.
    this.artifactBucket = new Bucket(this, 'ArtifactBucket', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.KMS,
      encryptionKey: this.key,
      bucketKeyEnabled: true,
      enforceSSL: true,
      lifecycleRules: [
        { expiration: Duration.days(30), abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
      removalPolicy: RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });

    this.ingestRole = this.ingestWriter(props);
    this.pipeline = this.ingestPipeline(props, this.ingestRole);

    this.fetchProject = new Project(this, 'FetchProject', {
      projectName: docsFetchProjectName(props.stageSlug),
      description: 'OrcaSonar: clone one docs site release and start the docs ingest pipeline',
      buildSpec: BuildSpec.fromObject(fetchBuildSpec()),
      environment: { buildImage: LinuxBuildImage.STANDARD_7_0, computeType: ComputeType.SMALL },
      encryptionKey: this.key,
      logging: this.buildLogs('FetchLogs', docsFetchProjectName(props.stageSlug), props),
      environmentVariables: {
        SOURCE_BUCKET: {
          type: BuildEnvironmentVariableType.PLAINTEXT,
          value: this.sourceBucket.bucketName,
        },
        PIPELINE_NAME: {
          type: BuildEnvironmentVariableType.PLAINTEXT,
          value: this.pipeline.pipelineName,
        },
        SOURCE_ACTION: {
          type: BuildEnvironmentVariableType.PLAINTEXT,
          value: DOCS_INGEST_SOURCE_ACTION_NAME,
        },
      },
      timeout: Duration.minutes(15),
    });
    this.sourceBucket.grantPut(this.fetchProject, 'sources/*');
    this.fetchProject.addToRolePolicy(
      new PolicyStatement({
        actions: ['codepipeline:StartPipelineExecution'],
        resources: [this.pipeline.pipelineArn],
      })
    );
    // Cloning through the connection. StartBuild checks GetConnection as this role: without it the dispatch
    // function's start fails with OAuthProviderException. Both prefixes, as the deployment pipelines' sources have.
    this.fetchProject.addToRolePolicy(
      new PolicyStatement({
        actions: [
          'codeconnections:UseConnection',
          'codeconnections:GetConnection',
          'codeconnections:GetConnectionToken',
          'codestar-connections:UseConnection',
          'codestar-connections:GetConnection',
          'codestar-connections:GetConnectionToken',
        ],
        resources: [props.connectionArn],
      })
    );

    // The dispatch function: its release guard, `release#<slug>`, then the fetch build.
    for (const statement of ingestItemStatements(
      props.table,
      props.keyArn,
      Stack.of(this).region
    )) {
      props.dispatchFunction.addToRolePolicy(statement);
    }
    props.dispatchFunction.addToRolePolicy(
      new PolicyStatement({
        actions: ['codebuild:StartBuild'],
        resources: [this.fetchProject.projectArn],
      })
    );
    // Starting a build with the connection as its source credentials passes the connection to CodeBuild.
    props.dispatchFunction.addToRolePolicy(
      new PolicyStatement({
        actions: ['codeconnections:PassConnection', 'codestar-connections:PassConnection'],
        resources: [props.connectionArn],
      })
    );
  }

  /** A build's log group, `/aws/codebuild/<project>`, kept as long as the stack's other logs. */
  private buildLogs(id: string, projectName: string, props: DocsIngestProps) {
    const logGroup = new LogGroup(this, id, {
      logGroupName: `/aws/codebuild/${projectName}`,
      retention: props.logRetention,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    return { cloudWatch: { logGroup } };
  }

  /**
   * The Ingest step's role: it may list and write the ingest bucket under `docs/` only, through IAM in this account,
   * which the Sonar key's default policy and the bucket's policy leave to IAM, and record the newest release it wrote.
   */
  private ingestWriter(props: DocsIngestProps): Role {
    const role = new Role(this, 'IngestRole', {
      assumedBy: new ServicePrincipal('codebuild.amazonaws.com'),
      description: 'OrcaSonar docs ingest: may write the ingest bucket under docs/ only',
    });
    role.addToPolicy(
      new PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [props.ingestBucket.bucketArn],
        conditions: { StringLike: { 's3:prefix': [`${DOCS_PREFIX}*`] } },
      })
    );
    role.addToPolicy(
      new PolicyStatement({
        actions: ['s3:PutObject', 's3:DeleteObject'],
        resources: [props.ingestBucket.arnForObjects(`${DOCS_PREFIX}*`)],
      })
    );
    // The bucket encrypts with the Sonar key, through S3 only.
    role.addToPolicy(
      new PolicyStatement({
        actions: ['kms:GenerateDataKey', 'kms:Decrypt'],
        resources: [props.keyArn],
        conditions: {
          StringEquals: { 'kms:ViaService': `s3.${Stack.of(this).region}.amazonaws.com` },
        },
      })
    );
    // `written#<slug>`, which orders the releases it writes (`CLAIM_RELEASE`).
    for (const statement of ingestItemStatements(
      props.table,
      props.keyArn,
      Stack.of(this).region
    )) {
      role.addToPolicy(statement);
    }
    return role;
  }

  /**
   * The pipeline, one run per release:
   *
   *   Source (S3, object key set per run) ─▶ Export (read-only) ─▶ Ingest (docs/<slug>/)
   *
   * Runs are started only by the fetch build, or by hand, never by a trigger, and run one at a time, in the order they
   * start: two releases of one site syncing at once could leave a mix of both. That order is the order the fetch builds
   * finished, so Ingest checks each release against the newest it wrote.
   */
  private ingestPipeline(props: DocsIngestProps, ingestRole: Role): Pipeline {
    const names = [...Object.keys(DOCS_INGEST_PIPELINE_VARIABLES), ALLOW_MASS_DELETE_VARIABLE];
    const runVariables = Object.fromEntries(
      names.map((name) => [name, { value: `#{variables.${name}}` }])
    );

    const pipeline = new Pipeline(this, 'Pipeline', {
      pipelineName: docsIngestPipelineName(props.stageSlug),
      pipelineType: PipelineType.V2,
      executionMode: ExecutionMode.QUEUED,
      // Every action runs in this account, on artifacts under the release files' key.
      artifactBucket: this.artifactBucket,
      restartExecutionOnUpdate: false,
      variables: [
        ...Object.entries(DOCS_INGEST_PIPELINE_VARIABLES).map(
          ([variableName, description]) => new Variable({ variableName, description })
        ),
        new Variable({
          variableName: ALLOW_MASS_DELETE_VARIABLE,
          defaultValue: '0',
          description:
            "1 lets Ingest delete more than half of the site's documents, for a restructure",
        }),
      ],
    });

    const source = new Artifact('Source');
    const documents = new Artifact('Documents');

    // CDK grants an S3 source action's role read access to its configured key only, but every run names its own
    // object, `sources/<slug>/<commit>.zip`, as in umccr/frontend-unimelb's site pipeline.
    // Trusted by the pipeline's role only, as CDK trusts the roles it makes for the other actions.
    const sourceRole = new Role(this, 'SourceActionRole', {
      assumedBy: new ArnPrincipal(pipeline.role.roleArn),
    });
    this.sourceBucket.grantRead(sourceRole, 'sources/*');
    pipeline.addStage({
      stageName: 'Source',
      actions: [
        new S3SourceAction({
          actionName: DOCS_INGEST_SOURCE_ACTION_NAME,
          bucket: this.sourceBucket,
          // Never used: every run overrides the object key. A run started without one fails on this missing key.
          bucketKey: 'sources/unset.zip',
          trigger: S3Trigger.NONE,
          output: source,
          role: sourceRole,
        }),
      ],
    });

    pipeline.addStage({
      stageName: 'Export',
      actions: [
        new CodeBuildAction({
          actionName: 'Export',
          project: this.exportProject(props),
          input: source,
          outputs: [documents],
          environmentVariables: runVariables,
        }),
      ],
    });

    pipeline.addStage({
      stageName: 'Ingest',
      actions: [
        new CodeBuildAction({
          actionName: 'Ingest',
          project: new PipelineProject(this, 'IngestProject', {
            projectName: docsIngestProjectName(props.stageSlug),
            description: 'OrcaSonar: write one docs release into the ingest bucket, docs/<slug>/',
            role: ingestRole,
            logging: this.buildLogs('IngestLogs', docsIngestProjectName(props.stageSlug), props),
            environment: {
              buildImage: LinuxBuildImage.STANDARD_7_0,
              computeType: ComputeType.SMALL,
              environmentVariables: {
                INGEST_BUCKET: {
                  type: BuildEnvironmentVariableType.PLAINTEXT,
                  value: props.ingestBucket.bucketName,
                },
                TABLE_NAME: {
                  type: BuildEnvironmentVariableType.PLAINTEXT,
                  value: props.table.tableName,
                },
              },
            },
            timeout: Duration.minutes(15),
            buildSpec: BuildSpec.fromObject({
              version: '0.2',
              env: { shell: 'bash' },
              phases: { build: { commands: [INGEST_COMMAND] } },
            }),
          }),
          input: documents,
          environmentVariables: runVariables,
        }),
      ],
    });

    // The S3 source action takes its object key from the start request only when the action allows it. CDK does not
    // model the setting, so it is set on the template.
    const cfnPipeline = pipeline.node.defaultChild as unknown as {
      addPropertyOverride(path: string, value: unknown): void;
    };
    cfnPipeline.addPropertyOverride(
      'Stages.0.Actions.0.Configuration.AllowOverrideForS3ObjectKey',
      'true'
    );
    return pipeline;
  }

  /** Export with the toolkit at the release's ref, from the source's root. No AWS access beyond the artifacts. */
  private exportProject(props: DocsIngestProps): PipelineProject {
    return new PipelineProject(this, 'ExportProject', {
      projectName: docsExportProjectName(props.stageSlug),
      description: 'OrcaSonar: export one docs release as documents for the index (read-only)',
      logging: this.buildLogs('ExportLogs', docsExportProjectName(props.stageSlug), props),
      environment: {
        buildImage: LinuxBuildImage.STANDARD_7_0,
        computeType: ComputeType.SMALL,
        environmentVariables: {
          SITE_ORIGIN: { type: BuildEnvironmentVariableType.PLAINTEXT, value: props.siteOrigin },
        },
      },
      timeout: Duration.minutes(30),
      buildSpec: BuildSpec.fromObject({
        version: '0.2',
        env: { shell: 'bash', variables: TOOLKIT_VARIABLES },
        phases: {
          // Node.js, which runs the toolkit: its releases need 24.12 or later.
          install: { 'runtime-versions': { nodejs: '24' }, commands: INSTALL_TOOLKIT },
          build: { commands: [EXPORT_COMMAND] },
        },
        artifacts: { 'base-directory': KB_DIR, files: ['**/*'] },
      }),
    });
  }
}
