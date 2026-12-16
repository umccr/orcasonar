import type { APIGatewayTokenAuthorizerEvent } from 'aws-lambda';
import { createAuthorizer, TokenRefused } from './authorizer';

const METHOD_ARN = 'arn:aws:execute-api:ap-southeast-2:000000000000:abc123/live/POST/api/v1/chat';

const event = (token: string): APIGatewayTokenAuthorizerEvent => ({
  type: 'TOKEN',
  authorizationToken: token,
  methodArn: METHOD_ARN,
});

describe('authorizer', () => {
  const logs: Record<string, unknown>[] = [];
  beforeEach(() => logs.splice(0));
  const authorize = createAuthorizer(
    async (token) => {
      if (token === 'expired.token.value') {
        throw new TokenRefused('expired', { cause: new Error('Token expired') });
      }
      if (token !== 'good.token.value') throw new TokenRefused('invalid');
      return {
        sub: 'reader-sub',
        aud: 'docs-app-client',
        email: 'reader@example.org',
        groups: ['bioinfo', 'admin'],
      };
    },
    (entry) => logs.push(entry)
  );

  test('allows every route of the stage for a valid token, and passes the caller on', async () => {
    const result = await authorize(event('Bearer good.token.value'));
    expect(result.principalId).toBe('reader-sub');
    expect(result.context).toEqual({
      sub: 'reader-sub',
      clientId: 'docs-app-client',
      email: 'reader@example.org',
      groups: 'bioinfo admin',
    });
    expect(result.policyDocument.Statement).toEqual([
      {
        Action: 'execute-api:Invoke',
        Effect: 'Allow',
        Resource: 'arn:aws:execute-api:ap-southeast-2:000000000000:abc123/live/*/*',
      },
    ]);
    expect(logs).toEqual([]);
  });

  test('passes an empty email and no groups for a token without them', async () => {
    const bare = createAuthorizer(
      async () => ({ sub: 'machine', aud: 'client', groups: [] }),
      () => undefined
    );
    expect((await bare(event('Bearer any.token.value'))).context).toEqual({
      sub: 'machine',
      clientId: 'client',
      email: '',
      groups: '',
    });
  });

  test.each(['', 'good.token.value', 'Basic abc', 'Bearer bad.token.value', 'Bearer a b'])(
    'refuses %p, and logs it as an invalid token',
    async (token) => {
      await expect(authorize(event(token))).rejects.toThrow('Unauthorized');
      expect(logs).toEqual([
        expect.objectContaining({ outcome: 'token-refused', reason: 'invalid' }),
      ]);
    }
  );

  test('logs the reason the verifier gave, with what it threw', async () => {
    await expect(authorize(event('Bearer expired.token.value'))).rejects.toThrow('Unauthorized');
    expect(logs).toEqual([
      { outcome: 'token-refused', reason: 'expired', error: 'Error', detail: 'Token expired' },
    ]);
  });

  // The pool's keys, or the verifier's configuration: every reader is refused, so it must not pass as a bad token.
  test('logs anything else the verifier throws as unexpected, without the token', async () => {
    const failing = createAuthorizer(
      async (token) => {
        throw new TypeError(`Cannot read ${token}`);
      },
      (entry) => logs.push(entry)
    );
    await expect(failing(event('Bearer secret.token.value'))).rejects.toThrow('Unauthorized');
    expect(logs).toEqual([
      {
        outcome: 'token-refused',
        reason: 'unexpected',
        error: 'TypeError',
        detail: 'Cannot read [removed]',
      },
    ]);
  });
});
