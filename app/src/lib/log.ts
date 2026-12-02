/**
 * One JSON line per event, with its `outcome`, which the alarms' metric filters count. A line never carries the
 * question, the answer or the reader's email. It lives here rather than in `aws/deps.ts` so that the authorizer can log
 * without bundling the AWS SDK clients the API functions build.
 */
export const log = (entry: Record<string, unknown>) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));
