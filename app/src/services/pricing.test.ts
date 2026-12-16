import { priceExchange, RETRIEVAL_USD, textUnits } from './pricing';

describe('pricing', () => {
  const typical = {
    usage: { inputTokens: 5000, outputTokens: 400 },
    guardedCharacters: 22_000,
    retrievals: 1,
  };

  // On Haiku 5.5 the guardrail's checks cost more than the model.
  test('prices a typical Haiku 5.5 answer at just under a cent', () => {
    const usd = priceExchange({ modelId: 'au.anthropic.claude-haiku-5-5', ...typical });
    expect(usd).toBeGreaterThan(0.009);
    expect(usd).toBeLessThan(0.01);
  });

  test('prices the same answer on Sonnet 5.5 at about 2.4 cents', () => {
    const usd = priceExchange({ modelId: 'au.anthropic.claude-sonnet-5-5', ...typical });
    expect(usd).toBeGreaterThan(0.023);
    expect(usd).toBeLessThan(0.025);
  });

  test('prices a search at one retrieval', () => {
    expect(priceExchange({ retrievals: 1 })).toBe(RETRIEVAL_USD);
  });

  test('prices an unknown model as the most expensive one', () => {
    const known = priceExchange({
      modelId: 'au.anthropic.claude-sonnet-5-5',
      usage: { inputTokens: 1000, outputTokens: 1000 },
      retrievals: 0,
    });
    const unknown = priceExchange({
      modelId: 'something-new',
      usage: { inputTokens: 1000, outputTokens: 1000 },
      retrievals: 0,
    });
    expect(unknown).toBe(known);
  });

  test('counts guardrail text units of up to 1,000 characters', () => {
    expect(textUnits(1)).toBe(1);
    expect(textUnits(1000)).toBe(1);
    expect(textUnits(1001)).toBe(2);
  });
});
