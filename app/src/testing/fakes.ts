import type { AppDeps } from '../app';
import { ApiError, invalidRequest } from '../lib/errors';
import type {
  AnswerEvent,
  AnswerRequest,
  AnswerStop,
  Answerer,
  GuardrailAction,
} from '../services/answer';
import type { BudgetLimits, Limit, Spend, SpendKeys, SpendStore } from '../services/budget';
import { Budget } from '../services/budget';
import type { Turn } from '../services/prompt';
import type { Passage, RetrieveOptions, Retriever } from '../services/retrieval';
import type {
  AuditEntry,
  AuditQuery,
  AuditStore,
  CallerExchange,
  ConversationStore,
  DocumentStore,
  DocumentView,
  ExchangeRecord,
  FeedbackRecord,
  RecordStore,
} from '../services/stores';

/** In-memory stand-ins for the AWS services, for tests and `pnpm dev`. */

export class MemorySpendStore implements SpendStore {
  readonly values = new Map<string, number>();

  async spent(keys: SpendKeys): Promise<Spend> {
    return {
      month: this.values.get(`month#${keys.month}`) ?? 0,
      caller: this.values.get(`caller#${keys.caller}`) ?? 0,
    };
  }

  async add(keys: SpendKeys, usd: number): Promise<void> {
    for (const key of [`month#${keys.month}`, `caller#${keys.caller}`]) {
      // Rounded as DynamoDB, which adds decimals exactly, would leave it.
      this.values.set(key, Math.round(((this.values.get(key) ?? 0) + usd) * 1e9) / 1e9);
    }
  }

  /** Marked limits, by counter: `caller#…` or `month#…`. */
  readonly over = new Set<string>();

  /** Checks and marks without awaiting in between, so concurrent marks are atomic, as DynamoDB's are. */
  async markOver(keys: SpendKeys, limit: Limit): Promise<boolean> {
    const key = limit === 'caller' ? `caller#${keys.caller}` : `month#${keys.month}`;
    if (this.over.has(key)) {
      return false;
    }
    this.over.add(key);
    return true;
  }
}

export class MemoryConversationStore implements ConversationStore {
  readonly turns = new Map<string, { owner: string; turns: Turn[] }>();

  async load(conversationId: string, ownerId: string): Promise<Turn[]> {
    const conversation = this.turns.get(conversationId);
    if (conversation && conversation.owner !== ownerId) {
      throw new ApiError(403, 'forbidden', 'That conversation belongs to someone else.');
    }
    return conversation?.turns.slice(-6) ?? [];
  }

  async append(conversationId: string, ownerId: string, turn: Turn): Promise<void> {
    const conversation = this.turns.get(conversationId) ?? { owner: ownerId, turns: [] };
    conversation.turns.push(turn);
    this.turns.set(conversationId, conversation);
  }
}

export class MemoryRecordStore implements RecordStore {
  readonly exchanges: ExchangeRecord[] = [];
  readonly feedback: FeedbackRecord[] = [];

  async putExchange(record: ExchangeRecord): Promise<void> {
    this.exchanges.push(record);
  }

  async putFeedback(record: FeedbackRecord): Promise<void> {
    this.feedback.push(record);
  }
}

export class MemoryAuditStore implements AuditStore {
  readonly entries: AuditEntry[] = [];

  async put(entry: AuditEntry): Promise<void> {
    this.entries.push(entry);
  }

  /** The cursor here is how many matching entries came before; DynamoDB's is the last entry's keys. */
  async list(query: AuditQuery): Promise<{ items: AuditEntry[]; cursor?: string }> {
    const matching = (await this.between(query.from, query.to)).filter(
      (entry) =>
        (!query.caller || entry.callerId === query.caller || entry.email === query.caller) &&
        (!query.outcome || entry.outcome === query.outcome)
    );
    const start = query.cursor === undefined ? 0 : Number(query.cursor);
    if (!Number.isInteger(start) || start < 0) {
      throw invalidRequest('cursor must be one a previous page returned.');
    }
    const items = matching.slice(start, start + query.limit);
    const next = start + items.length;
    return next < matching.length ? { items, cursor: String(next) } : { items };
  }

  async between(from: string, to: string): Promise<AuditEntry[]> {
    // As DynamoDB refuses a `BETWEEN` whose bounds are the wrong way round, rather than finding nothing.
    if (from > to) {
      throw Object.assign(
        new Error(
          'Invalid KeyConditionExpression: The BETWEEN operator requires upper bound to be greater than or equal to lower bound'
        ),
        { name: 'ValidationException' }
      );
    }
    return this.entries
      .filter((entry) => entry.at >= from && entry.at <= to)
      .sort((a, b) => b.at.localeCompare(a.at));
  }

  /** Only what the index by caller holds, as DynamoDB returns it. */
  async byCaller(callerId: string, from: string, to: string): Promise<CallerExchange[]> {
    return (await this.between(from, to))
      .filter((entry) => entry.callerId === callerId)
      .map(({ at, conversationId, question, outcome }) => ({
        callerId,
        at,
        conversationId,
        question,
        outcome,
      }));
  }

  async conversation(conversationId: string): Promise<AuditEntry[]> {
    return this.entries
      .filter((entry) => entry.conversationId === conversationId)
      .sort((a, b) => a.at.localeCompare(b.at));
  }
}

export class MemoryDocumentStore implements DocumentStore {
  constructor(readonly documents: DocumentView[] = []) {}

  async get(site: string, path: string): Promise<DocumentView | null> {
    return this.documents.find((document) => document.id === `${site}:${path}`) ?? null;
  }
}

/** Returns the given passages, filtered by site, as the knowledge base would. */
export class StaticRetriever implements Retriever {
  readonly calls: Array<{ query: string; options: RetrieveOptions }> = [];

  constructor(readonly passages: Passage[]) {}

  async retrieve(query: string, options: RetrieveOptions): Promise<Passage[]> {
    this.calls.push({ query, options });
    return this.passages
      .filter((passage) => !options.sites || options.sites.includes(passage.site))
      .slice(0, options.topK);
  }
}

/**
 * Streams a fixed answer in a few pieces, then reports usage, and then what the guardrail did, if anything, as Bedrock's
 * trace reports it once the answer ends.
 */
export class ScriptedAnswerer implements Answerer {
  readonly modelId = 'au.anthropic.claude-haiku-5-5';
  readonly requests: AnswerRequest[] = [];

  constructor(
    private readonly answer = 'Add one entry to the site registry [1], then push your docs [2].',
    private readonly usage = { inputTokens: 4920, outputTokens: 388 },
    private readonly guardrail?: GuardrailAction,
    /** How the model stopped, when it stopped before finishing. */
    private readonly stopped?: AnswerStop
  ) {}

  async *stream(request: AnswerRequest): AsyncIterable<AnswerEvent> {
    this.requests.push(request);
    yield { type: 'started' };
    for (const piece of this.answer.match(/.{1,16}/g) ?? []) {
      yield { type: 'delta', text: piece };
    }
    yield { type: 'usage', usage: this.usage };
    if (this.guardrail) {
      yield { type: 'guardrail', action: this.guardrail };
    }
    if (this.stopped) {
      yield {
        type: 'stopped',
        reason: this.stopped,
        stopReason: this.stopped === 'declined' ? 'content_filtered' : 'max_tokens',
      };
    }
  }
}

export const SAMPLE_PASSAGES: Passage[] = [
  {
    id: 'platform:onboarding',
    title: 'Onboarding a repository',
    url: 'https://docs.umccr.org/platform/onboarding/',
    site: 'platform',
    text: 'Register the site in infrastructure/sites.ts with its repository, branch and docs paths.',
    score: 0.82,
  },
  {
    id: 'platform:publishing',
    title: 'Publishing contract',
    url: 'https://docs.umccr.org/platform/publishing/',
    site: 'platform',
    text: 'A push to the site branch that changes its docs paths publishes it to dev, then prod.',
    score: 0.71,
  },
  {
    id: 'management-knowledgebase:Projects/orcahouse-internal-ui',
    title: 'OrcaHouse internal UI',
    url: 'https://docs.umccr.org/management-knowledgebase/Projects/orcahouse-internal-ui/',
    site: 'management-knowledgebase',
    text: 'An Athena browser for OrcaHouse, for internal users.',
    score: 0.4,
  },
];

export interface FakeDeps extends AppDeps {
  readonly spend: MemorySpendStore;
  readonly conversationStore: MemoryConversationStore;
  readonly recordStore: MemoryRecordStore;
  readonly auditStore: MemoryAuditStore;
  readonly staticRetriever: StaticRetriever;
  readonly scriptedAnswerer: ScriptedAnswerer;
  readonly logs: Record<string, unknown>[];
}

export const fakeDeps = (
  options: {
    passages?: Passage[];
    answerer?: ScriptedAnswerer;
    limits?: BudgetLimits;
    now?: Date;
    documents?: DocumentView[];
  } = {}
): FakeDeps => {
  const spend = new MemorySpendStore();
  const conversationStore = new MemoryConversationStore();
  const recordStore = new MemoryRecordStore();
  const auditStore = new MemoryAuditStore();
  const staticRetriever = new StaticRetriever(options.passages ?? SAMPLE_PASSAGES);
  const scriptedAnswerer = options.answerer ?? new ScriptedAnswerer();
  const clock = () => options.now ?? new Date('2026-10-12T03:00:00Z');
  const logs: Record<string, unknown>[] = [];
  return {
    stage: 'test',
    corsAllowOrigins: ['https://docs.dev.umccr.org'],
    minScore: 0,
    budget: new Budget(
      spend,
      options.limits ?? { monthlyUsd: 50, monthlyWarningShare: 0.95, callerDailyUsd: 1 },
      clock
    ),
    conversations: conversationStore,
    retriever: staticRetriever,
    records: recordStore,
    audit: auditStore,
    auditGroup: 'admin',
    documents: new MemoryDocumentStore(options.documents),
    answerer: () => scriptedAnswerer,
    clock,
    log: (entry) => logs.push(entry),
    spend,
    conversationStore,
    recordStore,
    auditStore,
    staticRetriever,
    scriptedAnswerer,
    logs,
  };
};
