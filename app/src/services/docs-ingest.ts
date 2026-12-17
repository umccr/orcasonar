import { z } from 'zod';

/**
 * A docs site release that umccr/frontend-unimelb's `DocsSites` pipeline announces, once its publish step has run, and
 * what OrcaSonar does with it: start its docs ingest pipeline on the release's commit, for the sites it indexes only.
 *
 * The announcement reaches the stage's `orcasonar-docs-<stage>` bus from the frontend account only (its policy), and
 * the bus's rule passes only announcements for this stage to the dispatch function. The function still checks every
 * field, because the pipeline it starts clones the named repository and writes under `docs/<slug>/`:
 *
 *  - an announcement that is malformed, or names a site with another repository than OrcaSonar's list, is
 *    `rejected-invalid`, which raises an alarm, and starts nothing;
 *  - a site OrcaSonar does not list is `ignored-not-indexed`: what OrcaSonar can quote is its own choice;
 *  - a release older than the newest one accepted for the site is `ignored-older-release`. The frontend announces every
 *    publish step that ran, including one the toolkit skipped because a newer release was already live, and EventBridge
 *    keeps no order;
 *  - anything else is `accepted`, once the fetch build has started. A guard or start that fails is `start-failed`, and
 *    throws, so the invocation is retried. The release stays accepted, and a retry of the same release passes the
 *    guard.
 *
 * Nothing here starts an ingestion job: the Ingest step's writes under `docs/` mark the index stale, and the
 * stateless stack's schedule starts one within 15 minutes (`./ingestion.ts`).
 */

/**
 * The announcement's source and type. Keep in step with `DOCS_PUBLISHED_SOURCE` and `DOCS_PUBLISHED_DETAIL_TYPE` in
 * `infrastructure/stage/docs-ingest.ts`, and with umccr/frontend-unimelb, which sends it.
 */
export const PUBLISHED_SOURCE = 'ccgcm.docs';
export const PUBLISHED_DETAIL_TYPE = 'Docs Site Published';

/** A site's slug: its path on the docs site, and its prefix in the ingest bucket, `docs/<slug>/`. */
const SLUG = /^[a-z0-9-]+$/;
const COMMIT = /^[0-9a-f]{40}$/;
/** A GitHub repository, `owner/name`. */
const REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
/**
 * A docs-toolkit release tag or full commit, never `latest`: the frontend resolved it before building the site, so
 * the index is exported with the toolkit that built the pages. The Export step checks the same.
 */
const PINNED_TOOLKIT_REF = /^(v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?|[0-9a-f]{40})$/;
const CONFIG_PATH = /^[A-Za-z0-9._/-]{1,256}$/;

/**
 * A path inside the repository to a site's settings, such as `docs-site.yml` or `docs/site/docs-site.yml`: relative,
 * with no `..`, `.` or empty segment, ending in `.yml` or `.yaml`.
 */
export const isSafeConfigPath = (path: string): boolean =>
  CONFIG_PATH.test(path) &&
  /\.ya?ml$/.test(path) &&
  path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');

const detailSchema = z.object({
  version: z.literal(1),
  stage: z.string(),
  slug: z.string().regex(SLUG),
  repository: z.string().regex(REPOSITORY),
  commit: z.string().regex(COMMIT),
  release: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  toolkitRef: z.string().regex(PINNED_TOOLKIT_REF),
  configPath: z.string().refine(isSafeConfigPath, 'not a safe relative .yml or .yaml path'),
});

/** One release of one site, as the ingest pipeline exports it. */
export interface DocsRelease {
  readonly slug: string;
  readonly repository: string;
  readonly commit: string;
  readonly release: number;
  readonly toolkitRef: string;
  readonly configPath: string;
}

/** The parts of an EventBridge event the dispatch reads. */
export interface PublishedEvent {
  readonly id?: string;
  readonly source?: string;
  readonly 'detail-type'?: string;
  readonly account?: string;
  readonly detail?: unknown;
}

export interface DispatchConfig {
  /** The stage this function serves, such as `dev`; announcements for another stage are refused. */
  readonly stage: string;
  /** The frontend account, the only one that announces releases. */
  readonly publisherAccount: string;
  /** The sites OrcaSonar indexes: slug to GitHub repository. */
  readonly sites: Readonly<Record<string, string>>;
}

/** The newest release accepted for each site. */
export interface ReleaseGuard {
  /** Records the release as the site's newest and answers true, unless a newer one was accepted already. */
  accept(release: DocsRelease): Promise<boolean>;
}

/** Starts the fetch build, which clones the release's commit and starts the ingest pipeline on it. */
export interface FetchStarter {
  /** Answers the build's ID. `token` makes a repeated start of the same announcement start one build. */
  start(release: DocsRelease, token: string): Promise<string>;
}

export interface DispatchDeps {
  readonly guard: ReleaseGuard;
  readonly fetch: FetchStarter;
  readonly log: (entry: Record<string, unknown>) => void;
}

export type DispatchOutcome =
  'accepted' | 'ignored-not-indexed' | 'rejected-invalid' | 'ignored-older-release';

type Parsed =
  | { readonly ok: true; readonly release: DocsRelease }
  | { readonly ok: false; readonly reason: string };

/** The announcement's release, or why it is refused. It does not look at OrcaSonar's list of sites. */
export const parseAnnouncement = (event: PublishedEvent, config: DispatchConfig): Parsed => {
  if (event.source !== PUBLISHED_SOURCE || event['detail-type'] !== PUBLISHED_DETAIL_TYPE) {
    return { ok: false, reason: 'not a docs release announcement' };
  }
  if (event.account !== config.publisherAccount) {
    return { ok: false, reason: `from account ${String(event.account)}, not the docs account` };
  }
  const parsed = detailSchema.safeParse(event.detail);
  if (!parsed.success) {
    const fields = [
      ...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || '(detail)')),
    ];
    return { ok: false, reason: `invalid ${fields.join(', ')}` };
  }
  const detail = parsed.data;
  if (detail.stage !== config.stage) {
    return { ok: false, reason: `for stage ${detail.stage}, not ${config.stage}` };
  }
  return {
    ok: true,
    release: {
      slug: detail.slug,
      repository: detail.repository,
      commit: detail.commit,
      release: detail.release,
      toolkitRef: detail.toolkitRef,
      configPath: detail.configPath,
    },
  };
};

/** What one announcement does; see the top of this file. */
export const dispatchAnnouncement = async (
  event: PublishedEvent,
  config: DispatchConfig,
  deps: DispatchDeps
): Promise<DispatchOutcome> => {
  const parsed = parseAnnouncement(event, config);
  if (!parsed.ok) {
    deps.log({ outcome: 'rejected-invalid', eventId: event.id, reason: parsed.reason });
    return 'rejected-invalid';
  }
  const { release } = parsed;
  const about = {
    eventId: event.id,
    slug: release.slug,
    repository: release.repository,
    release: release.release,
    commit: release.commit,
  };

  const repository = Object.hasOwn(config.sites, release.slug)
    ? config.sites[release.slug]
    : undefined;
  if (repository === undefined) {
    deps.log({ outcome: 'ignored-not-indexed', ...about });
    return 'ignored-not-indexed';
  }
  if (repository !== release.repository) {
    deps.log({
      outcome: 'rejected-invalid',
      ...about,
      reason: `${release.slug} is ${repository} in OrcaSonar's list of sites`,
    });
    return 'rejected-invalid';
  }

  const failed = (error: unknown): never => {
    deps.log({
      outcome: 'start-failed',
      ...about,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  };

  const newest = await deps.guard.accept(release).catch(failed);
  if (!newest) {
    deps.log({ outcome: 'ignored-older-release', ...about });
    return 'ignored-older-release';
  }

  // The event's ID, the same on every delivery of one announcement, so a repeated delivery starts one build.
  const token = event.id ?? `${release.slug}-${release.release}-${release.commit}`;
  const buildId = await deps.fetch.start(release, token).catch(failed);
  deps.log({ outcome: 'accepted', ...about, buildId });
  return 'accepted';
};
