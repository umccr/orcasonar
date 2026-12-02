import type { APIGatewayAuthorizerResult, APIGatewayTokenAuthorizerEvent } from 'aws-lambda';
import { errorDetail } from '../lib/errors';

/** The claims the authorizer passes on, from a verified Cognito ID token. */
export interface VerifiedClaims {
  readonly sub: string;
  /** For an ID token, the app client the reader signed in through. */
  readonly aud: string;
  /** The reader's email, for the audit log. */
  readonly email?: string;
  /** The reader's Cognito groups; members of the audit group may read the audit log. */
  readonly groups: readonly string[];
}

/**
 * Why a token was refused, as the `token-refused` log line names it: the logs tell a reader's token from a fault.
 *
 * - `expired`: a genuine token past its time, which a reader's app renews.
 * - `wrong-client`: a genuine token from the pool, issued to a client that is not allowed. Many at once mean a calling
 *   app's client ID is missing from the authorizer's list.
 * - `invalid`: anything else wrong with the token itself, such as one from another pool, a bad signature or an access
 *   token. Anyone can send one.
 * - `keys-unavailable`: the pool's signing keys could not be fetched or read, so no token can be checked.
 * - `unexpected`: a failure that is not the verifier's verdict on the token, such as a bug.
 *
 * The last two refuse every reader.
 */
export type RefusalReason =
  'expired' | 'wrong-client' | 'invalid' | 'keys-unavailable' | 'unexpected';

/** Thrown by a token verifier for a token it refuses, with the reason; `cause` is what the verifier threw. */
export class TokenRefused extends Error {
  constructor(
    readonly reason: RefusalReason,
    options?: { cause?: unknown }
  ) {
    super(`Token refused: ${reason}`, options);
    this.name = 'TokenRefused';
  }
}

/**
 * The API's Lambda authorizer (a TOKEN authorizer on `Authorization`). It accepts a Cognito ID token issued to an
 * allowed app client, the way the OrcaBus APIs accept the portal's, and passes the reader's `sub`, client ID, email and
 * groups to the functions. Context values must be strings, so the groups go as one, separated by spaces, which Cognito
 * group names cannot contain.
 *
 * API Gateway caches the result for five minutes per token, so the policy allows every route of the stage: a token
 * that is valid for one route is valid for all of them. Anything else is `Unauthorized`, which API Gateway turns into
 * a 401 without calling a function. Every refused token counts as an error of this function, so its errors cannot tell
 * a reader's expired token from keys that cannot be fetched: each refusal is logged as `token-refused` with its
 * reason, and with what the verifier threw, never the token.
 */
export const createAuthorizer =
  (
    verify: (token: string) => Promise<VerifiedClaims>,
    log: (entry: Record<string, unknown>) => void
  ) =>
  async (event: APIGatewayTokenAuthorizerEvent): Promise<APIGatewayAuthorizerResult> => {
    const match = /^Bearer ([A-Za-z0-9_=.-]+)$/.exec(event.authorizationToken ?? '');
    const token = match?.[1];
    if (!token) {
      log({ outcome: 'token-refused', reason: 'invalid' satisfies RefusalReason });
      throw new Error('Unauthorized');
    }
    let claims: VerifiedClaims;
    try {
      claims = await verify(token);
    } catch (error) {
      const refused = error instanceof TokenRefused;
      const cause: unknown = refused ? error.cause : error;
      log({
        outcome: 'token-refused',
        reason: refused ? error.reason : ('unexpected' satisfies RefusalReason),
        ...(cause === undefined ? {} : errorDetail(cause, [token])),
      });
      throw new Error('Unauthorized');
    }

    // arn:aws:execute-api:<region>:<account>:<api-id>/<stage>/<method>/<path>
    const [apiArn, stage] = event.methodArn.split('/');
    return {
      principalId: claims.sub,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Action: 'execute-api:Invoke', Effect: 'Allow', Resource: `${apiArn}/${stage}/*/*` },
        ],
      },
      context: {
        sub: claims.sub,
        clientId: claims.aud,
        email: claims.email ?? '',
        groups: claims.groups.join(' '),
      },
    };
  };
