import type { Environment } from 'aws-cdk-lib';

/**
 * Where OrcaSonar runs, and what it reads from outside its own stacks. Both stages, dev and prod, run in one UniMelb
 * account, `umccr-intelligence-prod`. What comes from other accounts, the certificate, the DNS zone and its
 * delegation role in `umccr-dns-prod`, and the Cognito pool and app clients in `umccr-auth-prod`, is published in that
 * account as SSM parameters under `/orcasonar/<stage>/` by `umccr/infrastructure-unimelb`'s
 * `umccr-intelligence/orcasonar-<stage>` unit, which copies the values from those accounts.
 */

export const REGION = 'ap-southeast-2';

/** The UniMelb account OrcaSonar uses. */
export const ACCOUNTS = {
  /** `umccr-intelligence-prod`: both stages, and the pipelines. */
  intelligence: { account: '782894464535', region: REGION },
} satisfies Record<string, Environment>;

/**
 * The SSM parameters `umccr-intelligence/orcasonar-<stage>` writes for a stage (`dev` or `prod`), which the stateless
 * stack reads as it deploys. Their names don't overlap OrcaSonar's own under the same prefix (`../stage/constants.ts`).
 */
export const platformParameters = (stageSlug: string) => {
  const prefix = `/orcasonar/${stageSlug}`;
  return {
    /** The API's hostname, such as `orcasonar.ccgcm.dev`. */
    hostname: `${prefix}/hostname`,
    /** A certificate in the stage's region that covers the hostname. */
    certificateArn: `${prefix}/certificate_arn`,
    /** The hostname's Route 53 zone, in `umccr-dns-prod`. */
    hostedZoneId: `${prefix}/dns/hosted_zone_id`,
    /** The role in `umccr-dns-prod` that lets this account write the hostname's records in that zone. */
    delegationRoleArn: `${prefix}/dns/delegation_role_arn`,
    /** The Cognito user pool readers sign in with, such as `ccgcm-auth-dev`, in `umccr-auth-prod`. */
    userPoolId: `${prefix}/cognito/user_pool_id`,
    /** An app client of that pool, by its name here, such as `docs`. */
    clientId: (client: string) => `${prefix}/cognito/client_ids/${client}`,
  };
};
