import { readFileSync } from 'fs';
import * as path from 'path';
import { App, Environment, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { parse } from 'yaml';
import { STAGE_ENVIRONMENTS } from '../infrastructure/environments';
import { platformParameters } from '../infrastructure/shared/platform';
import {
  DOCS_ORIGINS,
  getOrcaSonarStatefulStackProps,
  getOrcaSonarStatelessStackProps,
  OrcaSonarStage,
  PORTAL_ORIGINS,
} from '../infrastructure/stage/config';
import {
  APP_ROOT,
  AUDIT_CALLER_INDEX,
  AUDIT_INDEX,
  keyAlias,
  metricNamespace,
  ssmParameters,
} from '../infrastructure/stage/constants';
import { OrcaSonarStatefulStack } from '../infrastructure/stage/stateful-stack';
import { OrcaSonarStatelessStack } from '../infrastructure/stage/stateless-stack';
import {
  acknowledgeFindings,
  addAwsSolutionsChecks,
  expectNoUnacknowledgedFindings,
} from './cdk-nag-helpers';

const STAGES: OrcaSonarStage[] = ['DEV', 'PROD'];
const ENVIRONMENTS: Record<OrcaSonarStage, Environment> = {
  DEV: STAGE_ENVIRONMENTS.dev,
  PROD: STAGE_ENVIRONMENTS.prod,
};
/** Prod's own parameters and metric namespace: the stack most tests look at is prod's. */
const PROD = ssmParameters('prod');
const NAMESPACE = metricNamespace('prod');

// AwsSolutions findings accepted for OrcaSonar, with the reason each is acceptable.
const ACCEPTED_RULES = [
  // Lambda basic execution and the CDK-managed log retention roles. cdk-cross-account-route53's custom resource, which
  // writes the API's alias record in the DNS account, trips no rule: CDK builds its provider from plain resources.
  'AwsSolutions-IAM4',
  // Wildcards scoped to one prefix (docs/*, records/*, feedback/*), the stage's API routes, and the models behind
  // the inference profiles in the profiles' regions.
  'AwsSolutions-IAM5',
  // The buckets hold exported documents and records; S3 server access logs would only log the publish and the API.
  'AwsSolutions-S1',
  // API Gateway access and execution logs need the account-level CloudWatch role; enabled per stage once it is
  // confirmed. The functions log every outcome meanwhile.
  'AwsSolutions-APIG1',
  'AwsSolutions-APIG6',
  // Request validation happens in the functions (zod), with the same error shape as every other error.
  'AwsSolutions-APIG2',
  // The API is authorized by the Lambda authorizer (Cognito ID tokens), not by a Cognito user pool authorizer.
  'AwsSolutions-COG4',
  // OPTIONS (CORS preflight), /health and the API docs are deliberately open; API Gateway answers them itself, so no
  // function is reachable without a token.
  'AwsSolutions-APIG4',
];

const statefulStack = (stage: OrcaSonarStage) => {
  const app = new App();
  const stack = new OrcaSonarStatefulStack(app, `${stage}Stateful`, {
    env: ENVIRONMENTS[stage],
    ...getOrcaSonarStatefulStackProps(stage),
  });
  return { app, stack };
};

const statelessStack = (stage: OrcaSonarStage) => {
  const app = new App();
  const stack = new OrcaSonarStatelessStack(app, `${stage}Stateless`, {
    env: ENVIRONMENTS[stage],
    ...getOrcaSonarStatelessStackProps(stage),
  });
  return { app, stack };
};

/**
 * Checks must be attached before anything synthesizes the app: a later synth reuses the cached assembly and runs no
 * validation.
 */
const nagFindings = ({ app, stack }: { app: App; stack: Stack }) => {
  addAwsSolutionsChecks(stack);
  acknowledgeFindings(stack, ACCEPTED_RULES, 'Accepted for OrcaSonar; see test/stage.test.ts');
  return () => expectNoUnacknowledgedFindings(app);
};

describe('cdk-nag', () => {
  test.each(STAGES)('%s stateful stack reports no unacknowledged findings', (stage) => {
    expect(nagFindings(statefulStack(stage))).not.toThrow();
  });

  test.each(STAGES)('%s stateless stack reports no unacknowledged findings', (stage) => {
    expect(nagFindings(statelessStack(stage))).not.toThrow();
  });
});

describe('stateful stack', () => {
  const template = Template.fromStack(statefulStack('PROD').stack);

  test('creates a managed knowledge base, encrypted with the Sonar key', () => {
    template.hasResourceProperties('AWS::Bedrock::KnowledgeBase', {
      KnowledgeBaseConfiguration: {
        Type: 'MANAGED',
        ManagedKnowledgeBaseConfiguration: {
          EmbeddingModelType: 'MANAGED',
          ServerSideEncryptionConfiguration: { KmsKeyArn: Match.anyValue() },
        },
      },
    });
  });

  test('indexes the docs/ prefix of the ingest bucket, with the metadata beside each page', () => {
    template.hasResourceProperties('AWS::Bedrock::DataSource', {
      Name: 'docs',
      DataDeletionPolicy: 'DELETE',
      DataSourceConfiguration: {
        Type: 'MANAGED_KNOWLEDGE_BASE_CONNECTOR',
        ManagedKnowledgeBaseConnectorConfiguration: {
          ConnectorParameters: Match.objectLike({
            type: 'S3',
            // Required by the service even for a bucket in the same account.
            connectionConfiguration: {
              bucketName: Match.anyValue(),
              bucketOwnerAccountId: ENVIRONMENTS.PROD.account,
            },
            filterConfiguration: { inclusionPrefixes: ['docs/'] },
            // A prefix would move where the connector looks for `<page>.md.metadata.json`, away from the page.
            metadataFilesPrefix: Match.absent(),
          }),
        },
      },
    });
  });

  // `make ingest-dev` uploads as an administrator of the account, through IAM and the key's default policy.
  test('grants no one outside IAM the ingest bucket or the key', () => {
    const policies = JSON.stringify({
      ...template.findResources('AWS::S3::BucketPolicy'),
      ...template.findResources('AWS::KMS::Key'),
    });
    expect(policies).not.toContain('docs-publisher');
    expect(policies).not.toContain('aws:PrincipalArn');
    expect(policies).not.toContain('/docs/*');
  });

  test('expires records and feedback after 30 days, and keeps eval-set/', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({ Prefix: 'records/', ExpirationInDays: 30, Status: 'Enabled' }),
          Match.objectLike({ Prefix: 'feedback/', ExpirationInDays: 30, Status: 'Enabled' }),
        ]),
      },
    });
    expect(JSON.stringify(template.findResources('AWS::S3::Bucket'))).not.toContain('eval-set/');
  });

  // Both stages share one account, so every name that must be unique there carries the stage.
  test.each(STAGES)(
    '%s publishes its parameters under its own prefix, and names its key, table and index for the stage',
    (stage) => {
      const slug = stage.toLowerCase();
      const stageTemplate = Template.fromStack(statefulStack(stage).stack);
      const names = Object.values(stageTemplate.findResources('AWS::SSM::Parameter')).map(
        (parameter) => (parameter as { Properties: { Name: string } }).Properties.Name
      );
      // All but the API's URL, which the stateless stack writes.
      const { apiUrl, ...own } = ssmParameters(slug);
      expect(names.sort()).toEqual(Object.values(own).sort());
      expect(apiUrl).toBe(`/orcasonar/${slug}/api-url`);
      stageTemplate.hasResourceProperties('AWS::KMS::Alias', { AliasName: keyAlias(slug) });
      stageTemplate.hasResourceProperties('AWS::DynamoDB::Table', {
        TableName: `OrcaSonarTable-${slug}`,
      });
      stageTemplate.hasResourceProperties('AWS::Bedrock::KnowledgeBase', {
        Name: `orcasonar-${slug}`,
      });
    }
  );

  // A table update can create or delete one index at most, and a projection cannot change once the index exists, so
  // either change needs deploys of its own.
  test('indexes the audit log by time, and by caller with only what a list of conversations needs', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      GlobalSecondaryIndexes: [
        {
          IndexName: AUDIT_INDEX,
          KeySchema: [
            { AttributeName: 'auditPk', KeyType: 'HASH' },
            { AttributeName: 'at', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
        {
          IndexName: AUDIT_CALLER_INDEX,
          KeySchema: [
            { AttributeName: 'callerId', KeyType: 'HASH' },
            { AttributeName: 'at', KeyType: 'RANGE' },
          ],
          Projection: {
            ProjectionType: 'INCLUDE',
            NonKeyAttributes: ['conversationId', 'question', 'outcome'],
          },
        },
      ],
    });
  });

  test('protects the table and keeps data in prod', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      DeletionProtectionEnabled: true,
      TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
    });
    for (const type of [
      'AWS::S3::Bucket',
      'AWS::DynamoDB::Table',
      'AWS::KMS::Key',
      'AWS::Bedrock::KnowledgeBase',
      'AWS::Bedrock::DataSource',
    ]) {
      template.hasResource(type, {
        DeletionPolicy: 'RetainExceptOnCreate',
        UpdateReplacePolicy: 'Retain',
      });
    }
  });

  // The chat function guards the question too, so these filters see it as well as the answer.
  test('masks emails and phone numbers in answers only, and refuses keys and passwords either way', () => {
    template.hasResourceProperties('AWS::Bedrock::Guardrail', {
      SensitiveInformationPolicyConfig: {
        PiiEntitiesConfig: [
          { Type: 'EMAIL', Action: 'ANONYMIZE', InputEnabled: false },
          { Type: 'PHONE', Action: 'ANONYMIZE', InputEnabled: false },
          { Type: 'AWS_ACCESS_KEY', Action: 'BLOCK' },
          { Type: 'AWS_SECRET_KEY', Action: 'BLOCK' },
          { Type: 'PASSWORD', Action: 'BLOCK' },
        ],
      },
    });
    const [entities] = Object.values(template.findResources('AWS::Bedrock::Guardrail')).map(
      (guardrail) =>
        (
          guardrail as {
            Properties: { SensitiveInformationPolicyConfig: { PiiEntitiesConfig: object[] } };
          }
        ).Properties.SensitiveInformationPolicyConfig.PiiEntitiesConfig
    );
    // Nothing turns a filter off for answers, or for keys and passwords in questions.
    expect(JSON.stringify(entities)).not.toContain('OutputEnabled');
    expect(entities!.filter((entity) => 'InputEnabled' in entity)).toHaveLength(2);
  });

  // A chat function names the version it last read until it reads the new one.
  test.each(STAGES)('%s keeps a guardrail version it replaces', (stage) => {
    Template.fromStack(statefulStack(stage).stack).hasResource('AWS::Bedrock::GuardrailVersion', {
      UpdateReplacePolicy: 'Retain',
    });
  });

  // A failed first create must not leave orphans; the fixed table name and key alias would block the retry.
  test('retains nothing when its first create rolls back', () => {
    const resources = template.toJSON().Resources as Record<string, { DeletionPolicy?: string }>;
    const retained = Object.entries(resources)
      .filter(([, resource]) => resource.DeletionPolicy === 'Retain')
      .map(([logicalId]) => logicalId);
    expect(retained).toEqual([]);
  });
});

describe('stateless stack', () => {
  const template = Template.fromStack(statelessStack('PROD').stack);

  type CfnResource = { Type: string; Properties: Record<string, unknown> };
  type Integration = {
    Type: string;
    IntegrationResponses?: { ResponseTemplates?: Record<string, string> }[];
  };
  const resources = template.toJSON().Resources as Record<string, CfnResource>;
  /** A method's path, from its resource up to the API's root, which is not a `Ref`. */
  const pathOf = (resourceId: unknown): string => {
    const id = (resourceId as { Ref?: string }).Ref;
    if (!id) {
      return '';
    }
    const { ParentId, PathPart } = resources[id]!.Properties;
    return `${pathOf(ParentId)}/${String(PathPart)}`;
  };
  const methods = Object.values(resources)
    .filter((resource) => resource.Type === 'AWS::ApiGateway::Method')
    .map(({ Properties: method }) => ({
      route: `${String(method.HttpMethod)} ${pathOf(method.ResourceId)}`,
      authorization: method.AuthorizationType as string,
      integration: method.Integration as Integration,
    }));
  /** The body API Gateway answers a mock route with, decoded from its response template. */
  const staticBody = (route: string): string => {
    const integration = methods.find((method) => method.route === route)?.integration;
    const responseTemplate =
      integration?.IntegrationResponses?.[0]?.ResponseTemplates?.['text/html'];
    const encoded = /^\$util\.base64Decode\("([A-Za-z0-9+/=]+)"\)$/.exec(
      responseTemplate ?? ''
    )?.[1];
    if (!encoded) {
      throw new Error(`${route} has no static body`);
    }
    return Buffer.from(encoded, 'base64').toString('utf8');
  };

  test('streams /chat through the Lambda authorizer', () => {
    template.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'POST',
      AuthorizationType: 'CUSTOM',
      Integration: Match.objectLike({ ResponseTransferMode: 'STREAM' }),
    });
  });

  test('leaves only /health, the API docs and CORS preflight open', () => {
    const open = methods
      .filter((method) => method.authorization === 'NONE')
      .map((method) => method.route)
      .filter((route) => !route.startsWith('OPTIONS '));
    expect(open.sort()).toEqual([
      'GET /api/v1/health',
      'GET /schema/openapi.json',
      'GET /schema/swagger-ui',
    ]);
  });

  // Security Hub flags a Lambda that an API Gateway method reaches without authorization.
  test('reaches a function only through the authorizer; open routes are answered by API Gateway', () => {
    for (const method of methods) {
      if (method.authorization === 'NONE') {
        expect({ route: method.route, type: method.integration.Type }).toEqual({
          route: method.route,
          type: 'MOCK',
        });
      } else {
        expect({ route: method.route, authorization: method.authorization }).toEqual({
          route: method.route,
          authorization: 'CUSTOM',
        });
      }
    }
    expect(methods.filter((method) => method.integration.Type === 'AWS_PROXY')).toHaveLength(10);
  });

  test('serves the audit log from its own function, the only one that knows the audit group', () => {
    const functions = Object.entries(resources).filter(
      ([, resource]) => resource.Type === 'AWS::Lambda::Function'
    );
    const auditing = functions.filter(
      ([, resource]) =>
        (resource.Properties.Environment as { Variables?: Record<string, unknown> } | undefined)
          ?.Variables?.['AUDIT_GROUP'] !== undefined
    );
    expect(auditing).toHaveLength(1);
    const [auditId, audit] = auditing[0]!;
    // Prod's audit log is for the platform's administrators; dev's for its administrators and developers.
    expect(audit.Properties.Environment).toMatchObject({ Variables: { AUDIT_GROUP: 'admin' } });
    expect(getOrcaSonarStatelessStackProps('DEV').auditGroup).toBe('admin,devs');

    const routes = methods.filter((method) => method.route.startsWith('GET /api/v1/audit/'));
    expect(routes.map((method) => method.route).sort()).toEqual([
      'GET /api/v1/audit/conversations',
      'GET /api/v1/audit/conversations/{conversationId}',
      'GET /api/v1/audit/exchanges',
      'GET /api/v1/audit/usage',
    ]);
    for (const route of routes) {
      expect(route.authorization).toBe('CUSTOM');
      expect(JSON.stringify(route.integration)).toContain(auditId);
    }
  });

  test('lets only the audit function query the audit index', () => {
    const reading = Object.values(template.findResources('AWS::IAM::Policy')).filter((policy) =>
      JSON.stringify(policy).includes(`/index/${AUDIT_INDEX}`)
    );
    expect(reading).toHaveLength(1);
    expect(JSON.stringify(reading[0])).toContain('AuditFunctionServiceRole');
    expect(JSON.stringify(reading[0])).toContain('dynamodb:Query');
  });

  // History holds no audit information, so it needs neither the audit group nor the audit function.
  test("serves a reader's history from the query function, the only one that may query the index by caller", () => {
    const [queryId] = Object.entries(resources).find(
      ([id, resource]) =>
        resource.Type === 'AWS::Lambda::Function' && id.startsWith('QueryFunction')
    )!;
    const routes = methods.filter((method) => method.route.startsWith('GET /api/v1/chat/'));
    expect(routes.map((method) => method.route).sort()).toEqual([
      'GET /api/v1/chat/history',
      'GET /api/v1/chat/history/{conversationId}',
    ]);
    for (const route of routes) {
      expect(route.authorization).toBe('CUSTOM');
      expect(JSON.stringify(route.integration)).toContain(queryId);
    }

    const reading = Object.values(template.findResources('AWS::IAM::Policy')).filter((policy) =>
      JSON.stringify(policy).includes(`/index/${AUDIT_CALLER_INDEX}`)
    );
    expect(reading).toHaveLength(1);
    expect(JSON.stringify(reading[0])).toContain('QueryFunctionServiceRole');
    expect(JSON.stringify(reading[0])).toContain('dynamodb:Query');
  });

  test('answers /health with the stage, without a function', () => {
    expect(JSON.parse(staticBody('GET /api/v1/health'))).toMatchObject({
      status: 'ok',
      stage: 'prod',
    });
  });

  test("serves the OpenAPI contract with this stage's API as its server", () => {
    const document = JSON.parse(staticBody('GET /schema/openapi.json')) as {
      servers: unknown;
      paths: Record<string, unknown>;
    };
    expect(document.servers).toEqual([{ url: '/api/v1', description: 'This stage' }]);
    expect(Object.keys(document.paths)).toContain('/chat');
  });

  test('serves Swagger UI pinned, checked by hash and under a content security policy', () => {
    const page = staticBody('GET /schema/swagger-ui');
    expect(page).toContain('http-equiv="Content-Security-Policy"');
    expect(page).toContain("default-src 'none'");
    expect(page).toContain("url: '/schema/openapi.json'");
    expect(page).toMatch(
      /swagger-ui-dist@\d+\.\d+\.\d+\/swagger-ui-bundle\.js" integrity="sha384-/
    );
  });

  test('accepts ID tokens through a token authorizer cached for five minutes', () => {
    template.hasResourceProperties('AWS::ApiGateway::Authorizer', {
      Type: 'TOKEN',
      IdentitySource: 'method.request.header.Authorization',
      AuthorizerResultTtlInSeconds: 300,
    });
  });

  test("allows CORS from prod's docs and portal hosts only", () => {
    const cors = JSON.stringify(template.findResources('AWS::ApiGateway::Method'));
    for (const origin of [...DOCS_ORIGINS.PROD, ...PORTAL_ORIGINS.PROD]) {
      expect(cors).toContain(origin);
    }
    expect(DOCS_ORIGINS.PROD).toEqual(['https://docs.ccgcm.org']);
    expect(PORTAL_ORIGINS.PROD).toEqual(['https://portal.ccgcm.org']);
    expect(cors).not.toContain('ccgcm.dev');
    expect(cors).not.toContain('umccr.org');
  });

  test('allows CORS from dev’s docs and portal hosts only, over HTTPS', () => {
    expect(getOrcaSonarStatelessStackProps('DEV').corsAllowOrigins).toEqual([
      'https://docs.ccgcm.dev',
      'https://portal.ccgcm.dev',
    ]);
  });

  test.each(STAGES)(
    "%s accepts ID tokens from the stage's docs and portal clients, by their own parameters",
    (stage) => {
      const slug = stage.toLowerCase();
      expect(getOrcaSonarStatelessStackProps(stage).allowedClientIdParameters).toEqual([
        `/orcasonar/${slug}/cognito/client_ids/docs`,
        `/orcasonar/${slug}/cognito/client_ids/portal`,
      ]);
    }
  );

  // infrastructure-unimelb's `umccr-intelligence/orcasonar-<stage>` unit writes them, copied from the DNS and auth
  // accounts; CloudFormation reads them as it deploys.
  test("reads the hostname, certificate, zone, delegation role, pool and clients from the stage's parameters", () => {
    const parameters = Object.values(
      template.toJSON().Parameters as Record<string, { Default?: string }>
    )
      .map((parameter) => parameter.Default)
      .filter((name): name is string => name?.startsWith('/orcasonar/') ?? false);
    const platform = platformParameters('prod');
    expect(parameters).toEqual(
      expect.arrayContaining([
        platform.hostname,
        platform.certificateArn,
        platform.hostedZoneId,
        platform.delegationRoleArn,
        platform.userPoolId,
        platform.clientId('docs'),
        platform.clientId('portal'),
      ])
    );
    expect(parameters.every((name) => name.startsWith('/orcasonar/prod/'))).toBe(true);
  });

  // The zone is in umccr-dns-prod; a stack can write there only through the zone's delegation role.
  test("writes the API's alias record into the DNS account through the delegation role", () => {
    const records = Object.values(
      template.findResources('Custom::CrossAccountRoute53RecordSet')
    ) as { Properties: Record<string, unknown> }[];
    expect(records).toHaveLength(1);
    const record = records[0]!.Properties;
    const recordSets = JSON.stringify(record['ResourceRecordSets']);
    expect(recordSets).toContain('\\"Type\\":\\"A\\"');
    expect(recordSets).toContain('RegionalDomainName');
    expect(JSON.stringify(record['HostedZoneId'])).toContain('orcasonarproddnshostedzoneid');
    expect(JSON.stringify(record['AssumeRoleArn'])).toContain('orcasonarproddnsdelegationrolearn');
    template.resourceCountIs('AWS::Route53::RecordSet', 0);
    // The only role that may assume a role made outside this stack. The docs ingest pipeline's role assumes its own
    // action roles, which are in this stack.
    type Statement = { Action: string | string[]; Resource: unknown };
    const localRole = (resource: unknown) => {
      const [id, attribute] = (resource as { 'Fn::GetAtt'?: [string, string] })['Fn::GetAtt'] ?? [];
      return attribute === 'Arn' && resources[id ?? '']?.Type === 'AWS::IAM::Role';
    };
    const assuming = Object.entries(template.findResources('AWS::IAM::Policy')).filter(
      ([, policy]) =>
        (
          policy as { Properties: { PolicyDocument: { Statement: Statement[] } } }
        ).Properties.PolicyDocument.Statement.some(
          (statement) =>
            [statement.Action].flat().includes('sts:AssumeRole') && !localRole(statement.Resource)
        )
    );
    expect(assuming.map(([id]) => id)).toEqual([
      expect.stringMatching(/^ApiAliascrossaccountrecordsethandlerrolePolicy/),
    ]);
  });

  test('names the API and its WAF metric for the stage, which share an account', () => {
    template.hasResourceProperties('AWS::ApiGateway::RestApi', { Name: 'OrcaSonarApi-prod' });
    template.hasResourceProperties('AWS::WAFv2::WebACL', {
      VisibilityConfig: Match.objectLike({ MetricName: 'OrcaSonarApi-prod' }),
    });
  });

  test('puts WAF in front of the API', () => {
    template.resourceCountIs('AWS::WAFv2::WebACL', 1);
    template.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
  });

  test('lets the chat function call only the Australian profiles and their models', () => {
    const policies = JSON.stringify(template.findResources('AWS::IAM::Policy'));
    for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5']) {
      expect(policies).toContain(`inference-profile/au.anthropic.${model}`);
      expect(policies).toContain(`ap-southeast-4::foundation-model/anthropic.${model}`);
    }
    // Only the 5.5 models: their predecessors' agreements were never accepted in the account.
    expect(policies).not.toMatch(/claude-sonnet-5"|claude-haiku-4-5/);
    expect(policies).not.toMatch(/foundation-model\/\*"/);
  });

  test('backs the budget with an AWS Budgets action that denies Bedrock', () => {
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({ BudgetLimit: { Amount: 50, Unit: 'USD' } }),
    });
    template.hasResourceProperties('AWS::Budgets::BudgetsAction', {
      ActionType: 'APPLY_IAM_POLICY',
      ApprovalModel: 'AUTOMATIC',
    });
  });

  test('creates the budget, and the action role with its policy, before the budget action', () => {
    const [budgetId] = Object.keys(template.findResources('AWS::Budgets::Budget'));
    const [action] = Object.values(template.findResources('AWS::Budgets::BudgetsAction')) as {
      Properties: { BudgetName: unknown };
      DependsOn?: string[];
    }[];
    expect(action!.Properties.BudgetName).toEqual({ Ref: budgetId });
    const rolePolicies = Object.keys(template.findResources('AWS::IAM::Policy')).filter((id) =>
      id.startsWith('BudgetActionRoleDefaultPolicy')
    );
    expect(rolePolicies).toHaveLength(1);
    expect(action!.DependsOn).toEqual(expect.arrayContaining(rolePolicies));
  });

  test('answers API Gateway errors in the API error shape, with CORS headers', () => {
    const contract = parse(readFileSync(path.join(APP_ROOT, 'schema', 'openapi.yaml'), 'utf8')) as {
      components: {
        schemas: { Error: { properties: { error: { properties: { code: { enum: string[] } } } } } };
      };
    };
    const codes = contract.components.schemas.Error.properties.error.properties.code.enum;
    const responses = Object.values(template.findResources('AWS::ApiGateway::GatewayResponse')).map(
      ({ Properties: response }) => {
        const body = String(response.ResponseTemplates['application/json']).replace(
          '$context.error.messageString',
          '"Missing Authentication Token"'
        );
        return {
          type: response.ResponseType as string,
          status: response.StatusCode as string | undefined,
          error: (JSON.parse(body) as { error: { code: string; message: string } }).error,
          origin: response.ResponseParameters['gatewayresponse.header.Access-Control-Allow-Origin'],
        };
      }
    );
    expect(responses.map((response) => response.type).sort()).toEqual([
      'ACCESS_DENIED',
      'DEFAULT_4XX',
      'DEFAULT_5XX',
      'MISSING_AUTHENTICATION_TOKEN',
      'THROTTLED',
      'UNAUTHORIZED',
      'WAF_FILTERED',
    ]);
    for (const response of responses) {
      expect(codes).toContain(response.error.code);
      expect(response.error.message).not.toBe('');
      expect(response.origin).toBe('method.request.header.Origin');
    }
    const byType = Object.fromEntries(responses.map((response) => [response.type, response]));
    expect(byType['UNAUTHORIZED']!.error.code).toBe('unauthorized');
    expect(byType['WAF_FILTERED']!.error.code).toBe('forbidden');
    expect(byType['THROTTLED']!.error.code).toBe('throttled');
    expect(byType['MISSING_AUTHENTICATION_TOKEN']).toMatchObject({
      status: '404',
      error: { code: 'not-found' },
    });
  });

  test('lets the chat function read the guardrail version as it changes', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          GUARDRAIL_VERSION_PARAMETER: PROD.guardrailVersion,
        }),
      },
    });
    const policies = JSON.stringify(template.findResources('AWS::IAM::Policy'));
    expect(policies).toContain('ssm:GetParameter');
    expect(policies).toContain(`:parameter${PROD.guardrailVersion}`);
  });

  test('follows each ingestion job, and raises an alarm when one fails', () => {
    expect(JSON.stringify(template.findResources('AWS::IAM::Policy'))).toContain(
      'bedrock:GetIngestionJob'
    );
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      LogGroupName: { Ref: Match.stringLikeRegexp('^IngestRunFunctionLogGroup') },
      FilterPattern: '{ $.outcome = "job-failed" }',
      MetricTransformations: [
        Match.objectLike({ MetricNamespace: NAMESPACE, MetricName: 'IngestionJobsFailed' }),
      ],
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: NAMESPACE,
      MetricName: 'IngestionJobsFailed',
      Threshold: 1,
    });
    // The function's own log group, rather than one that a log retention function would create.
    template.resourceCountIs('Custom::LogRetention', 0);
  });

  test('checks for changed documents every 15 minutes', () => {
    template.hasResourceProperties('AWS::Events::Rule', {
      ScheduleExpression: 'rate(15 minutes)',
    });
  });

  type Alarms = Record<string, { Properties: { AlarmActions?: unknown[]; OKActions?: unknown[] } }>;
  const notifyingAlarms = (alarms: Alarms) =>
    Object.entries(alarms).filter(
      ([, { Properties: alarm }]) => alarm.AlarmActions ?? alarm.OKActions
    );

  // Until the stage's Slack channel exists (phase 2), the alarms change state in CloudWatch only.
  test.each(STAGES)('%s tells no one while it names no alerts topic', (stage) => {
    expect(getOrcaSonarStatelessStackProps(stage).alertsTopicName).toBeUndefined();
    const alarms = template.findResources('AWS::CloudWatch::Alarm') as Alarms;
    expect(Object.keys(alarms).length).toBeGreaterThan(1);
    expect(notifyingAlarms(alarms)).toEqual([]);
  });

  // A cost leaving its bounds is the only alert; the other alarms are state to look at in CloudWatch.
  test('tells the alerts topic only when spend goes over a limit, as it fires and not as it clears', () => {
    const stack = new OrcaSonarStatelessStack(new App(), 'AlertingStateless', {
      env: ENVIRONMENTS.PROD,
      ...getOrcaSonarStatelessStackProps('PROD'),
      alertsTopicName: 'AwsChatBotTopic-alert-prod',
    });
    const alarms = Template.fromStack(stack).findResources('AWS::CloudWatch::Alarm') as Alarms;
    const notifying = notifyingAlarms(alarms);
    expect(notifying.map(([id]) => id)).toEqual([
      expect.stringMatching(/^MonthlyBudgetNearlySpentAlarm/),
      expect.stringMatching(/^CallerCapSpentAlarm/),
    ]);
    for (const [, { Properties: alarm }] of notifying) {
      // The account's topic, which AWS Chatbot posts to Slack; the stack never sets its policy.
      expect(JSON.stringify(alarm.AlarmActions)).toMatch(
        /:sns:ap-southeast-2:\d{12}:AwsChatBotTopic-alert-prod"/
      );
      expect(alarm.OKActions).toBeUndefined();
    }
    expect(
      JSON.stringify(Template.fromStack(stack).findResources('AWS::SNS::TopicPolicy'))
    ).not.toContain('AwsChatBotTopic');
  });

  test("keeps the budget's notices on their own topic, which only AWS Budgets may publish to", () => {
    const [topic] = Object.keys(template.findResources('AWS::SNS::Topic'));
    // Kept from when the topic carried only the budget's notices, so that it is never replaced.
    expect(topic).toMatch(/^BudgetTopic/);
    const policy = JSON.stringify(template.findResources('AWS::SNS::TopicPolicy'));
    expect(policy).toContain('budgets.amazonaws.com');
    expect(policy).not.toContain('cloudwatch.amazonaws.com');
    template.hasResourceProperties('AWS::Budgets::Budget', {
      NotificationsWithSubscribers: [
        Match.objectLike({ Subscribers: [{ SubscriptionType: 'SNS', Address: { Ref: topic } }] }),
      ],
    });
  });

  test("emails the budget's notices to the addresses configured for the stage", () => {
    const stack = new OrcaSonarStatelessStack(new App(), 'AlertedStateless', {
      env: ENVIRONMENTS.PROD,
      ...getOrcaSonarStatelessStackProps('PROD'),
      alertEmails: ['platform-alerts@example.org'],
    });
    Template.fromStack(stack).hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'platform-alerts@example.org',
    });
  });

  // The functions answer their own errors, a streamed answer's after its 200, so Lambda errors miss them.
  test('alarms on failed answers and writes, which the chat function logs rather than throws', () => {
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      LogGroupName: { Ref: Match.stringLikeRegexp('^ChatFunctionLogGroup') },
      FilterPattern:
        '{ ((($.outcome = "stream-error") || ($.outcome = "answer-error")) && ' +
        '($.code = "unavailable")) || ($.outcome = "error") }',
      MetricTransformations: [
        Match.objectLike({ MetricNamespace: NAMESPACE, MetricName: 'AnswersFailed' }),
      ],
    });
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      LogGroupName: { Ref: Match.stringLikeRegexp('^ChatFunctionLogGroup') },
      FilterPattern: '{ ($.outcome = "settle-error") || ($.outcome = "write-error") }',
      MetricTransformations: [
        Match.objectLike({ MetricNamespace: NAMESPACE, MetricName: 'WritesFailed' }),
      ],
    });
    for (const metric of ['AnswersFailed', 'WritesFailed']) {
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        Namespace: NAMESPACE,
        MetricName: metric,
      });
    }
    // Searches, documents and feedback answer 5XX when they fail.
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: 'AWS/ApiGateway',
      MetricName: '5XXError',
    });
  });

  test("alarms apart when the month's spend reaches 95% of the budget and when a caller's goes over the cap", () => {
    for (const [limit, metric] of [
      ['month', 'MonthlyBudgetNearlySpent'],
      ['caller', 'CallerCapSpent'],
    ]) {
      template.hasResourceProperties('AWS::Logs::MetricFilter', {
        LogGroupName: { Ref: Match.stringLikeRegexp('^ChatFunctionLogGroup') },
        FilterPattern: `{ ($.outcome = "over-limit") && ($.limit = "${limit}") }`,
        MetricTransformations: [
          Match.objectLike({ MetricNamespace: NAMESPACE, MetricName: metric, MetricValue: '1' }),
        ],
      });
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        Namespace: NAMESPACE,
        MetricName: metric,
        Statistic: 'Sum',
        Threshold: 1,
        Period: 300,
      });
    }
    // The amounts the Slack post names, and the chat function warns at.
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'MonthlyBudgetNearlySpent',
      AlarmDescription: Match.stringLikeRegexp('reached 95% of its \\$50 budget'),
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'CallerCapSpent',
      AlarmDescription: Match.stringLikeRegexp('the \\$1 daily cap'),
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          MONTHLY_BUDGET_USD: '50',
          MONTHLY_WARNING_SHARE: '0.95',
          CALLER_DAILY_USD: '1',
        }),
      },
    });
  });

  // Questions are only ever text for the model, so these rules would block readers and protect nothing.
  test('only counts the managed body rules that questions about links, HTML or addresses trip', () => {
    template.hasResourceProperties('AWS::WAFv2::WebACL', {
      Rules: Match.arrayWith([
        Match.objectLike({
          Name: 'AWSManagedRulesCommonRuleSet',
          Statement: {
            ManagedRuleGroupStatement: {
              VendorName: 'AWS',
              Name: 'AWSManagedRulesCommonRuleSet',
              RuleActionOverrides: [
                { Name: 'GenericLFI_BODY', ActionToUse: { Count: {} } },
                { Name: 'GenericRFI_BODY', ActionToUse: { Count: {} } },
                { Name: 'CrossSiteScripting_BODY', ActionToUse: { Count: {} } },
                { Name: 'EC2MetaDataSSRF_BODY', ActionToUse: { Count: {} } },
              ],
            },
          },
        }),
      ]),
    });
  });
});
