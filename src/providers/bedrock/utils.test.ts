import { Context } from 'hono';

// src/utils/env.ts uses top-level await, which ts-jest's CJS output cannot
// load; only Environment(c).AWS_ENDPOINT_DOMAIN is reached from this suite.
jest.mock('../../utils/env', () => ({
  Environment: () => process.env,
}));

import {
  getAssumedRoleCredentials,
  providerAssumedRoleCredentials,
  resolveSessionTags,
} from './utils';

const STS_XML = `<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>AKIA-TEST</AccessKeyId><SecretAccessKey>secret</SecretAccessKey><SessionToken>token</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`;

function fakeContext(overrides: Record<string, any> = {}): Context {
  return {
    env: process.env,
    get: (key: string) => overrides[key],
  } as unknown as Context;
}

describe('resolveSessionTags', () => {
  afterEach(() => {
    delete process.env.AWS_BEDROCK_SESSION_TAGS;
  });

  test('object form (config) passes through', () => {
    const tags = resolveSessionTags(fakeContext(), {
      awsSessionTags: { Team: 'dept-a', App: 'invoicer' },
    } as any);
    expect(tags).toEqual({ Team: 'dept-a', App: 'invoicer' });
  });

  test('string form (header) parses as JSON', () => {
    const tags = resolveSessionTags(fakeContext(), {
      awsSessionTags: '{"Team": "dept-a"}',
    } as any);
    expect(tags).toEqual({ Team: 'dept-a' });
  });

  test('invalid JSON throws an error naming the source', () => {
    expect(() =>
      resolveSessionTags(fakeContext(), {
        awsSessionTags: 'not json',
      } as any)
    ).toThrow(/awsSessionTags/);
  });

  test('non-string tag values are rejected', () => {
    expect(() =>
      resolveSessionTags(fakeContext(), {
        awsSessionTags: '{"Team": {"nested": true}}',
      } as any)
    ).toThrow(/awsSessionTags/);
  });

  test('operator tags from the environment win on key collision', () => {
    process.env.AWS_BEDROCK_SESSION_TAGS =
      '{"Team": "operator-pinned", "Env": "prod"}';
    const tags = resolveSessionTags(fakeContext(), {
      awsSessionTags: { Team: 'caller-supplied', App: 'invoicer' },
    } as any);
    expect(tags).toEqual({
      Team: 'operator-pinned',
      Env: 'prod',
      App: 'invoicer',
    });
  });

  test('returns undefined when no tags are configured anywhere', () => {
    expect(resolveSessionTags(fakeContext(), {} as any)).toBeUndefined();
  });
});

describe('getAssumedRoleCredentials session tags', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  test('tags reach STS in wire format, sorted and URL-encoded', async () => {
    let fetchedUrl = '';
    global.fetch = (async (url: any) => {
      fetchedUrl = String(url);
      return new Response(STS_XML, { status: 200 });
    }) as any;

    await getAssumedRoleCredentials(
      fakeContext(),
      'arn:aws:iam::111122223333:role/team-a',
      '',
      'us-east-1',
      { accessKeyId: 'AKIA-FAKE', secretAccessKey: 'fake-secret' },
      { Team: 'dept a', App: 'invoicer' }
    );

    expect(fetchedUrl).toContain(
      '&Tags.member.1.Key=App&Tags.member.1.Value=invoicer'
    );
    expect(fetchedUrl).toContain(
      '&Tags.member.2.Key=Team&Tags.member.2.Value=dept%20a'
    );
  });

  test('no tags leaves the AssumeRole URL unchanged', async () => {
    let fetchedUrl = '';
    global.fetch = (async (url: any) => {
      fetchedUrl = String(url);
      return new Response(STS_XML, { status: 200 });
    }) as any;

    await getAssumedRoleCredentials(
      fakeContext(),
      'arn:aws:iam::111122223333:role/team-a',
      '',
      'us-east-1',
      { accessKeyId: 'AKIA-FAKE', secretAccessKey: 'fake-secret' }
    );

    expect(fetchedUrl).not.toContain('Tags.member');
  });

  test('sessions with different tags do not share a cache key', async () => {
    const seenKeys: string[] = [];
    const c = fakeContext({
      getFromCacheByKey: async (_env: any, key: string) => {
        seenKeys.push(key);
        // Return a cached value so the call short-circuits before any network.
        return { accessKeyId: 'cached' };
      },
    });
    const call = (tags?: Record<string, string>) =>
      getAssumedRoleCredentials(
        c,
        'arn:aws:iam::111122223333:role/team-a',
        '',
        'us-east-1',
        undefined,
        tags
      );

    await call({ Team: 'a' });
    await call({ Team: 'b' });
    await call({ Team: 'a' });
    await call(undefined);

    // Different tags must be different sessions; identical tags share one.
    expect(seenKeys[0]).not.toEqual(seenKeys[1]);
    expect(seenKeys[0]).toEqual(seenKeys[2]);
    // Tag-less callers keep the exact previous cache key shape.
    expect(seenKeys[3]).toEqual(
      'arn:aws:iam::111122223333:role/team-a//us-east-1'
    );
  });
});

describe('providerAssumedRoleCredentials session tags', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
    delete process.env.AWS_ASSUME_ROLE_SOURCE_ARN;
    delete process.env.AWS_ASSUME_ROLE_ACCESS_KEY_ID;
    delete process.env.AWS_ASSUME_ROLE_SECRET_ACCESS_KEY;
    delete process.env.AWS_BEDROCK_SESSION_TAGS;
  });

  test('tags ride the destination hop only', async () => {
    process.env.AWS_ASSUME_ROLE_SOURCE_ARN =
      'arn:aws:iam::999999999999:role/gateway-source';
    process.env.AWS_ASSUME_ROLE_ACCESS_KEY_ID = 'AKIA-FAKE';
    process.env.AWS_ASSUME_ROLE_SECRET_ACCESS_KEY = 'fake-secret';
    process.env.AWS_BEDROCK_SESSION_TAGS = '{"Env": "prod"}';

    const fetchedUrls: string[] = [];
    global.fetch = (async (url: any) => {
      fetchedUrls.push(String(url));
      return new Response(STS_XML, { status: 200 });
    }) as any;

    const providerOptions: any = {
      awsRoleArn: 'arn:aws:iam::111122223333:role/team-a',
      awsRegion: 'us-east-1',
      awsSessionTags: { Team: 'dept-a' },
    };
    await providerAssumedRoleCredentials(fakeContext(), providerOptions);

    expect(fetchedUrls).toHaveLength(2);
    // The source hop is the gateway's internal identity: no tags.
    expect(fetchedUrls[0]).toContain('gateway-source');
    expect(fetchedUrls[0]).not.toContain('Tags.member');
    // The destination hop signs the Bedrock calls: caller tags merged with
    // the operator-pinned environment tags.
    expect(fetchedUrls[1]).toContain(
      '&Tags.member.1.Key=Env&Tags.member.1.Value=prod'
    );
    expect(fetchedUrls[1]).toContain(
      '&Tags.member.2.Key=Team&Tags.member.2.Value=dept-a'
    );
    expect(providerOptions.awsAccessKeyId).toEqual('AKIA-TEST');
  });
});
