import {
  CognitoJwtInvalidClientIdError,
  FetchError,
  JwkInvalidKtyError,
  JwkInvalidUseError,
  JwksNotAvailableInCacheError,
  JwksValidationError,
  JwkValidationError,
  JwtBaseError,
  JwtExpiredError,
} from 'aws-jwt-verify/error';
import type { CognitoIdTokenPayload } from 'aws-jwt-verify/jwt-model';
import type { RefusalReason, VerifiedClaims } from '../services/authorizer';
import { TokenRefused } from '../services/authorizer';

/**
 * Why `aws-jwt-verify` refused a token, from the class of what it threw. Never from the error's name: the library sets
 * none of its own, and the bundle is minified, which renames classes. It checks a token's signature before its claims,
 * so `expired` and `wrong-client` are only ever genuine tokens from the pool.
 *
 * A token naming another pool as its issuer is refused with a `ParameterValidationError` ("issuer not configured")
 * before its signature is checked, so that error reads as `invalid`: anyone can send one. The verifier's own settings
 * are checked when it is created, which fails the function's start, not a token.
 */
export const refusalReason = (error: unknown): RefusalReason => {
  if (error instanceof JwtExpiredError) {
    return 'expired';
  }
  if (error instanceof CognitoJwtInvalidClientIdError) {
    return 'wrong-client';
  }
  // Fetching the pool's keys failed, or what came back was not a set of signing keys.
  if (
    error instanceof FetchError ||
    error instanceof JwksValidationError ||
    error instanceof JwkValidationError ||
    error instanceof JwkInvalidUseError ||
    error instanceof JwkInvalidKtyError ||
    error instanceof JwksNotAvailableInCacheError
  ) {
    return 'keys-unavailable';
  }
  return error instanceof JwtBaseError ? 'invalid' : 'unexpected';
};

/**
 * The claims of a Cognito ID token that `verify` accepts. A token it refuses throws `TokenRefused`, with the reason and
 * what `verify` threw.
 */
export const cognitoClaims =
  (verify: (token: string) => Promise<CognitoIdTokenPayload>) =>
  async (token: string): Promise<VerifiedClaims> => {
    let payload: CognitoIdTokenPayload;
    try {
      payload = await verify(token);
    } catch (error) {
      throw new TokenRefused(refusalReason(error), { cause: error });
    }
    const email = payload['email'];
    return {
      sub: payload.sub,
      aud: String(payload.aud),
      email: typeof email === 'string' ? email : undefined,
      groups: payload['cognito:groups'] ?? [],
    };
  };
