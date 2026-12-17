import type { CodeBuildClient } from '@aws-sdk/client-codebuild';
import { StartBuildCommand } from '@aws-sdk/client-codebuild';
import type { DocsRelease, FetchStarter } from '../services/docs-ingest';

/**
 * The fetch build's environment, which its buildspec reads and passes on as the ingest pipeline's variables. Keep in
 * step with `DOCS_INGEST_PIPELINE_VARIABLES` in `infrastructure/stage/docs-ingest.ts`, less `ALLOW_MASS_DELETE`.
 */
export const FETCH_VARIABLES = [
  'SLUG',
  'REPO',
  'COMMIT',
  'RELEASE',
  'CONFIG_PATH',
  'TOOLKIT_REF',
] as const;

/** CodeBuild's longest idempotency token. */
const MAX_IDEMPOTENCY_TOKEN_LENGTH = 64;

export interface FetchBuildTarget {
  readonly projectName: string;
  /** The umccr organisation's CodeConnections connection, which clones the repository. */
  readonly connectionArn: string;
  /**
   * The fetch build's buildspec, passed with every start: with its source replaced by the repository, the project
   * would otherwise run the repository's own `buildspec.yml`, with this project's role.
   */
  readonly buildspec: string;
}

/**
 * Starts the fetch build on the release's repository at its commit: CodeBuild clones it through the connection, so no
 * GitHub credential exists in OrcaSonar.
 */
export class CodeBuildFetchStarter implements FetchStarter {
  constructor(
    private readonly client: Pick<CodeBuildClient, 'send'>,
    private readonly target: FetchBuildTarget
  ) {
    // CodeBuild takes an empty override as none, and runs the source's own buildspec.yml.
    if (target.buildspec.trim() === '') {
      throw new Error("No fetch buildspec: CodeBuild would run the repository's own buildspec.yml");
    }
  }

  async start(release: DocsRelease, token: string): Promise<string> {
    const variables: Record<(typeof FETCH_VARIABLES)[number], string> = {
      SLUG: release.slug,
      REPO: release.repository,
      COMMIT: release.commit,
      RELEASE: String(release.release),
      CONFIG_PATH: release.configPath,
      TOOLKIT_REF: release.toolkitRef,
    };
    const result = await this.client.send(
      new StartBuildCommand({
        projectName: this.target.projectName,
        sourceTypeOverride: 'GITHUB',
        sourceLocationOverride: `https://github.com/${release.repository}.git`,
        sourceVersion: release.commit,
        sourceAuthOverride: { type: 'CODECONNECTIONS', resource: this.target.connectionArn },
        buildspecOverride: this.target.buildspec,
        environmentVariablesOverride: Object.entries(variables).map(([name, value]) => ({
          name,
          value,
          type: 'PLAINTEXT',
        })),
        idempotencyToken: token.slice(0, MAX_IDEMPOTENCY_TOKEN_LENGTH),
      })
    );
    return result.build?.id ?? 'unknown';
  }
}
