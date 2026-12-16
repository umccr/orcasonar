import type { Message } from './prompt';
import type { Usage } from './pricing';

export type AnswerEvent =
  /**
   * The model accepted the request, and its answer is streaming. A call refused before this, as for missing model
   * access or throttling, bills nothing; from here, tokens can be billed even if the stream then fails.
   */
  | { readonly type: 'started' }
  | { readonly type: 'delta'; readonly text: string }
  | { readonly type: 'usage'; readonly usage: Usage }
  /**
   * The guardrail intervened: `blocked` when it refused the question or replaced the answer with its blocked message,
   * `masked` when it only masked values, such as an email address, in an answer that otherwise stands.
   */
  | { readonly type: 'guardrail'; readonly action: GuardrailAction }
  /**
   * The model stopped before it finished: `max-tokens` at the length limit, which its thinking counts towards, and
   * `declined` when its safety classifiers declined the request. `stopReason` is Bedrock's own, such as
   * `content_filtered`.
   */
  | { readonly type: 'stopped'; readonly reason: AnswerStop; readonly stopReason: string };

export type GuardrailAction = 'blocked' | 'masked';

export type AnswerStop = 'max-tokens' | 'declined';

/** How much the model thinks before it answers, as Claude's `effort` sets it. */
export type AnswerEffort = 'low' | 'medium' | 'high';

/**
 * What the guardrail did to an exchange, as the records and the audit log keep it: `intervened` when it blocked the
 * question or the answer, `masked` when it only masked values in the answer.
 */
export type GuardrailOutcome = 'none' | 'masked' | 'intervened';

export interface AnswerRequest {
  readonly system: string;
  readonly messages: Message[];
  readonly maxTokens: number;
  readonly effort: AnswerEffort;
}

/** Streams an answer from the model, with the guardrail applied: `started` first, once the model accepts it. */
export interface Answerer {
  readonly modelId: string;
  stream(request: AnswerRequest): AsyncIterable<AnswerEvent>;
}

/**
 * The answer's length limit, which caps the most expensive answer. Claude Haiku 5.5 and Sonnet 5.5 think before they
 * answer, and their thinking counts towards it, so it leaves room for both.
 */
export const MAX_ANSWER_TOKENS = 3000;

/**
 * Claude Haiku 5.5's default, set here so that it holds for any answer model; Claude Sonnet 5.5's default is `high`.
 * `low` answers sooner and thinks less; compare the two on real questions before changing it.
 */
export const ANSWER_EFFORT: AnswerEffort = 'medium';
