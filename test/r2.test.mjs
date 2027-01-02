import assert from 'node:assert/strict';
import test from 'node:test';
import {checkAccess} from '../src/check-access.mjs';
import {digest, openBucket} from '../src/r2.mjs';
import {publicBase} from '../src/r2-config.mjs';
import {R2Index} from '../src/r2-index.mjs';
import {withSource} from '../src/patch.mjs';
import {encodeDirectory} from '../src/transport.mjs';

const env = {R2_ACCOUNT_ID: 'a'.repeat(32), R2_ACCESS_KEY_ID: 'test-id', R2_SECRET_ACCESS_KEY: 'test-secret'};
const origin = 'https://craftengine-extension-indexes.gtemc.net';
const s3 = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/craftengine-extension-indexes`;
const missing = () => new Response('<Error><Code>NoSuchKey</Code></Error>', {status: 404});
const tag = bytes => `"${digest(bytes).slice(0, 32)}"`;

// All requests, including signed ones, stop at this in-memory S3 endpoint.
async function fixture() {
  const files = new Map(), calls = [];
  const options = {cors: '*'};
  async function send(request) {
    const {url, headers, method} = request;
    const signed = url.startsWith(s3 + '/');
    const key = url.slice((signed ? s3 : origin).length + 1);
    const current = files.get(key);
    const body = method === 'PUT' && Buffer.from(await request.arrayBuffer());
    calls.push({url, headers, method, key, body, signed, redirect: request.redirect});
    const failure = options.fail?.(key, method, signed);
    if (failure) return failure;
    if (method === 'PUT') {
      const condition = headers.get('if-match');
      if ((condition && (!current || condition !== tag(current))) || (current && headers.get('if-none-match') === '*')) {
        return new Response(null, {status: 412});
      }
      files.set(key, body);
      return new Response(null, {headers: {ETag: tag(body)}});
    }
    if (!current) return missing();
    // Cloudflare can weaken the ETag when it compresses a JSON response.
    const compressed = key.endsWith('.json') && headers.get('accept-encoding') !== 'identity';
    const etag = compressed ? `W/${tag(current)}` : tag(current);
    return new Response(current, {headers: {ETag: etag, 'Access-Control-Allow-Origin': options.cors}});
  }
  const bucket = await openBucket(env, {send});
  const published = await openBucket({}, {send, readOnly: true, verifyCors: true});
  return {bucket, published, files, calls, options, store: new R2Index(bucket),
    writes: () => calls.filter(call => call.method === 'PUT').map(call => call.key)};
}

const types = {plugin: {en: 'Plugin', 'zh-Hans': '插件'}};
const catalog = {
  version: 1, transportVersion: 2, updatedAt: '2026-10-01T01:23:45.678Z', types,
  entries: Array.from({length: 30}, (_, i) => ({
    issue: i < 10 ? i + 1 : 200 + i, revision: 1, types: ['plugin'], name: `Plugin ${i}`,
    source: 'external', author: 'Owner', description: 'Approved', url: `https://example.org/plugin-${i}`,
  })),
  removed: [{issue: 101, request: 102, urlHash: 'f'.repeat(64)}],
};
const image = Buffer.from('xxxxftypavif');
const path = `media/${digest(image)}.avif`;
const project = {
  source: 'github', url: 'https://github.com/Owner/Plugin', repositoryId: 1,
  author: 'Owner', description: 'A plugin', types: [], name: 'Plugin',
  display: {icon: 'sha256:' + digest('original')},
};
const listing = {...withSource({...project, issue: 90, revision: 2}, 3, project), display: {icon: path}};
const illustrated = {...catalog, entries: [...catalog.entries, listing]};
const media = new Map([[path, image]]);

async function initialize(store, index = catalog, media) {
  const {etag} = await store.readIndex({allowEmpty: true});
  assert.equal(etag, null);
  const result = await store.writeIndex(etag, index, {media});
  assert.equal(result.hash, digest(encodeDirectory(index).get('index.bjson')));
}

async function checkDirectory(bucket, index) {
  for (const [key, bytes] of encodeDirectory(index)) {
    assert.deepEqual((await bucket.get(key)).bytes, bytes, key);
  }
}

test('R2 S3 requests sign only the bucket endpoint with auto region and the payload hash', async () => {
  const {bucket, published, calls} = await fixture();
  const body = Buffer.from('{}');
  await bucket.put('index.json', body, {match: null});
  await bucket.put('index.json', body, {match: tag(body)});
  await published.get('index.json');
  assert.equal(calls[0].headers.get('if-none-match'), '*');
  assert.equal(calls[1].headers.get('if-match'), tag(body));
  for (const {url, redirect, headers} of calls.slice(0, 2)) {
    assert.equal(url, s3 + '/index.json');
    assert.equal(redirect, 'error');
    assert.match(headers.get('authorization'), /^AWS4-HMAC-SHA256 Credential=test-id\/\d+\/auto\/s3\/aws4_request,/);
    assert.equal(headers.get('x-amz-content-sha256'), digest(body));
    assert.equal(headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(headers.get('cache-control'), 'no-store');
  }
  assert.equal(calls[2].url, origin + '/index.json');
  assert.equal(calls[2].headers.has('authorization'), false);
  assert.equal(calls[2].headers.get('origin'), 'https://momirealms.net');
  await assert.rejects(published.put('index.json', body), /read-only/);
  for (const key of ['../index.json', '/media', 'a//b', 'a?b', 'a#b', '%2f', 'https://example.org']) {
    await assert.rejects(bucket.get(key), /object key/);
  }
  assert.equal(calls.length, 3);
});

test('bad endpoints or credentials, broken responses and missing buckets never initialize an index', async () => {
  for (const R2_PUBLIC_BASE_URL of ['http://example.org', 'https://a:b@host', 'https://host/?key=abc',
    'https://github.com', 'https://raw.githubusercontent.com/', 'https://user.github.io', 'https://craftengine-extension-indexes.gtemc.cn']) {
    assert.throws(() => publicBase({R2_PUBLIC_BASE_URL}));
  }
  for (const change of [{R2_ACCOUNT_ID: 'a/b'}, {R2_BUCKET: 'x.y'}, {R2_ACCESS_KEY_ID: ''}, {R2_SECRET_ACCESS_KEY: ''}]) {
    await assert.rejects(openBucket({...env, ...change}), /R2_/);
  }
  const {store, published, options, writes, bucket} = await fixture();
  await assert.rejects(store.readIndex(), /not initialized/);
  await assert.rejects(published.get('index.json'), /404/);
  for (const status of [404, 403, 500, 301]) {
    options.fail = () => new Response('<Code>NoSuchBucket</Code>', {status});
    await assert.rejects(store.readIndex({allowEmpty: true}), /HTTP/);
  }
  options.fail = () => new Response('abc');
  await assert.rejects(bucket.get('index.json', 2), /size limit/);
  await assert.rejects(store.readIndex(), /ETag/);
  options.fail = () => { throw new Error(env.R2_SECRET_ACCESS_KEY); };
  await assert.rejects(store.readIndex(), error => !error.stack.includes(env.R2_SECRET_ACCESS_KEY));
  assert.deepEqual(writes(), []);
});

test('R2 stages approved files and switches the Wiki root last for public readers', async () => {
  const {store, published, calls, files, writes} = await fixture();
  await initialize(store, illustrated, media);
  assert.deepEqual(writes().slice(-2), ['index.json', 'index.bjson']);
  assert.equal(writes().filter(key => key.startsWith('records/')).length, 3);
  assert.equal(writes().filter(key => key.startsWith('chunks/')).length, 3);
  const manifest = JSON.parse(files.get('index.json'));
  assert.equal(manifest.projects['90@2'], 'Plugin · Owner');
  assert.deepEqual(manifest.removed, [101]);
  assert.deepEqual(Object.keys(manifest.records).sort(), ['0-99', '100-199', '200-299']);
  for (const {key, headers} of calls.filter(call => call.method === 'PUT')) {
    if (key.endsWith('.bjson')) assert.equal(headers.get('content-type'), 'application/octet-stream');
    if (key === path) assert.equal(headers.get('content-type'), 'image/avif');
    assert.equal(headers.get('content-encoding'), null);
    assert.equal(headers.get('cache-control').includes('immutable'), key.includes('/'));
  }
  calls.length = 0;
  const {index, etag} = await new R2Index(published).readIndex();
  assert.equal(etag, null);
  assert.deepEqual(index, illustrated);
  await checkDirectory(published, index);
  assert.deepEqual((await published.get(path)).bytes, image);
  assert.deepEqual(calls.map(call => call.key).sort(), [...files.keys()].sort());
  assert.ok(calls.every(call => !call.signed && call.method === 'GET' &&
    call.headers.get('origin') === 'https://momirealms.net'));
});

test('signed reads request identity encoding and reject weak ETags before conditional updates', async () => {
  const {store, bucket, files, calls, options, writes} = await fixture();
  await initialize(store);
  calls.length = 0;
  options.fail = (key, method, signed) => {
    if (signed && method === 'GET' && key === 'index.json') {
      const body = files.get(key);
      return new Response(body, {headers: {ETag: `W/${tag(body)}`}});
    }
  };
  const reader = new R2Index(bucket);
  await assert.rejects(reader.readIndex(), /Weak R2 ETag.*index\.json/);
  assert.equal(calls.length, 1);

  options.fail = undefined;
  const {etag, index} = await reader.readIndex();
  assert.equal(etag, tag(files.get('index.json')));
  assert.deepEqual(index, catalog);
  assert.deepEqual(writes(), []);
  for (const {headers} of calls) {
    assert.equal(headers.get('accept-encoding'), 'identity');
    assert.doesNotMatch(headers.get('authorization'), /accept-encoding/);
  }
});

test('a public denial reports the public endpoint and Cloudflare diagnostics without dumping the response', async () => {
  const {bucket, published, options} = await fixture();
  options.fail = () => new Response('sensitive body', {status: 403, headers: {
    'cf-ray': 'a738a6d73d35c631-AMS', 'cf-mitigated': 'challenge', 'set-cookie': 'private',
  }});
  await assert.rejects(bucket.get('index.json'), {message: 'R2 GET index.json failed (HTTP 403).'});
  await assert.rejects(published.get('index.json'), {
    message: `Public GET ${origin}/index.json failed (HTTP 403, CF-Ray a738a6d73d35c631-AMS, Cloudflare challenge).`,
  });
});

test('the Actions check makes one anonymous GET to the public manifest without cache busting or redirects', async () => {
  const {store, calls, files} = await fixture();
  await initialize(store);
  const send = async request => {
    calls.push(request);
    return new Response(files.get('index.json'), {headers: {
      'cf-ray': 'a738a6d73d35c631-AMS', 'cf-cache-status': 'DYNAMIC', 'Access-Control-Allow-Origin': '*',
    }});
  };
  calls.length = 0;
  const result = await checkAccess(send);
  assert.deepEqual(result, {status: 200, challenge: false, cors: true, ray: 'a738a6d73d35c631-AMS', cache: 'DYNAMIC'});
  assert.equal(calls.length, 1);
  const [request] = calls;
  assert.equal(request.url, origin + '/index.json');
  assert.equal(request.method, 'GET');
  assert.equal(request.redirect, 'error');
  assert.deepEqual([...request.headers], [['origin', 'https://momirealms.net']]);
});

test('the Actions check distinguishes a challenge, HTTP denial, CORS and invalid content without logging private data', async () => {
  const challenge = await checkAccess(async () => new Response('private', {status: 403, headers: {
    'cf-ray': 'a738a52d39eff27a-IAD', 'cf-mitigated': 'challenge', 'set-cookie': 'private',
  }}));
  assert.equal(challenge.status, 403);
  assert.equal(challenge.ray, 'a738a52d39eff27a-IAD');
  assert.equal(challenge.error, 'Cloudflare challenge');
  assert.doesNotMatch(JSON.stringify(challenge), /private/);
  for (const [status, headers, expected] of [
    [403, {}, 'HTTP request rejected'],
    [200, {'cf-ray': 'untrusted value'}, 'Missing wildcard CORS'],
    [200, {'access-control-allow-origin': '*'}, 'Unreadable index.json'],
    [200, {'cf-mitigated': 'challenge'}, 'Cloudflare challenge'],
  ]) {
    const result = await checkAccess(async () => new Response('<html>', {status, headers}));
    assert.equal(result.error, expected);
    assert.equal(result.ray, '-');
  }
  assert.equal((await checkAccess(async () => { throw new Error('private'); })).error, 'Network error or redirect');
});

test('public CORS checks require a wildcard even when the response allows the Wiki origin', async () => {
  const {published, options, files, writes} = await fixture();
  files.set(path, image);
  for (const cors of ['https://momirealms.net', 'https://example.org', '']) {
    options.cors = cors;
    await assert.rejects(published.get(path), /CORS check failed at media/);
  }
  options.cors = '*';
  assert.deepEqual((await published.get(path)).bytes, image);
  assert.deepEqual(writes(), []);
});

test('repair restores missing or damaged images and skips unchanged objects on retry', async () => {
  const {store, bucket, files, calls, writes} = await fixture();
  await initialize(store, illustrated, media);
  const retry = new R2Index(bucket);
  const {etag, index} = await retry.readIndex();
  calls.length = 0;
  files.delete(path);
  await retry.writeIndex(etag, index, {media, repair: true});
  assert.deepEqual(writes(), [path]);
  assert.deepEqual(files.get(path), image);
  calls.length = 0;
  files.set(path, Buffer.from('corrupt'));
  await retry.writeIndex(etag, index, {media, repair: true});
  assert.deepEqual(writes(), [path]);
  assert.deepEqual(files.get(path), image);
  calls.length = 0;
  await retry.writeIndex(etag, index, {media, repair: true});
  assert.deepEqual(writes(), []);
});

test('a missing or mismatched approved image blocks writes, and pending reviews stay out of media/', async () => {
  const {store, files, writes} = await fixture();
  await store.readIndex({allowEmpty: true});
  await assert.rejects(store.writeIndex(null, illustrated), /image/);
  await assert.rejects(store.writeIndex(null, illustrated, {media: new Map([[path, Buffer.from('wrong')]])}), /image/);
  assert.deepEqual(writes(), []);
  const extra = `media/${digest('pending')}.avif`;
  await store.writeIndex(null, illustrated, {media: new Map([...media, [extra, Buffer.from('pending')]])});
  assert.equal(files.has(extra), false);
});

test('conditional updates reject racing initialization, stale sync and stale edits without losing records', async () => {
  const {store, bucket, files, calls, writes} = await fixture();
  const other = new R2Index(bucket);
  await other.readIndex({allowEmpty: true});
  await store.readIndex({allowEmpty: true});
  await store.writeIndex(null, catalog);
  await assert.rejects(other.writeIndex(null, catalog), /existing R2/);
  const {etag, index} = await other.readIndex();
  const next = structuredClone(index);
  next.entries[0].revision++;
  await store.writeIndex(etag, next);
  const root = files.get('index.bjson');
  calls.length = 0;
  await assert.rejects(other.syncTransport(etag, index), /Concurrent R2 update during synchronization/);
  assert.deepEqual(writes(), []);
  index.entries[1].revision++;
  await assert.rejects(other.writeIndex(etag, index), /Concurrent R2/);
  assert.deepEqual(files.get('index.bjson'), root);
  assert.deepEqual((await other.readIndex()).index, next);
});

test('scan batches reuse the approved index and the latest conditional write without another read', async () => {
  const {store, bucket, calls} = await fixture();
  await initialize(store);
  const scan = new R2Index(bucket);
  const first = await scan.readIndex({reuse: true});
  calls.length = 0;
  first.index.entries[0].revision++;
  assert.equal((await scan.readIndex({reuse: true})).index.entries[0].revision, 1);
  assert.equal(calls.length, 0);
  await scan.writeIndex(first.etag, first.index);
  const writes = calls.length;
  const latest = await scan.readIndex({reuse: true});
  assert.notEqual(latest.etag, first.etag);
  assert.deepEqual(latest.index, first.index);
  assert.equal(calls.length, writes);
});

test('edits reuse unaffected records and chunks and leave previous URLs available to in-flight readers', async () => {
  const {store, calls, files, writes} = await fixture();
  await initialize(store);
  const before = [...files.keys()];
  const {etag, index} = await store.readIndex();
  calls.length = 0;
  assert.equal(await store.writeIndex(etag, index), undefined);
  assert.deepEqual(writes(), []);
  index.entries[0].description = 'Changed';
  index.entries[0].revision++;
  await store.writeIndex(etag, index);
  assert.equal(writes().filter(key => key.startsWith('records/')).length, 1);
  assert.equal(writes().filter(key => key.startsWith('chunks/')).length, 2);
  assert.ok(before.every(key => files.has(key)));
  index.entries.length = 0;
  assert.equal((await store.readIndex()).index.entries.length, 30);
});

test('publication errors leave a usable previous root and sync can repair a failed switch or damaged chunk', async () => {
  const {store, bucket, calls, files, options, writes} = await fixture();
  await initialize(store);
  const before = files.get('index.bjson');
  const {etag, index} = await store.readIndex();
  index.entries[0].revision++;
  options.fail = (key, method) => method === 'PUT' && key.startsWith('chunks/') ? new Response(null, {status: 500}) : null;
  await assert.rejects(store.writeIndex(etag, index), /500/);
  assert.equal(files.get('index.bjson'), before);
  assert.deepEqual((await store.readIndex()).index, catalog);
  options.fail = (key, method) => key === 'index.bjson' && method === 'PUT' ? new Response(null, {status: 503}) : null;
  await assert.rejects(store.writeIndex(etag, index), /503/);
  assert.equal(files.get('index.bjson'), before);
  options.fail = undefined;
  const retry = new R2Index(bucket);
  const current = await retry.readIndex();
  assert.deepEqual(current.index, index);
  const [root, chunk, another] = encodeDirectory(index);
  files.delete(chunk[0]);
  files.set(another[0], Buffer.from('wrong'));
  calls.length = 0;
  await retry.syncTransport(current.etag, current.index);
  assert.deepEqual(new Set(writes()), new Set([chunk[0], another[0], root[0]]));
  assert.deepEqual((await new R2Index(bucket).readIndex()).index, index);
  await checkDirectory(bucket, index);
});

test('corrupt record groups or references are rejected without issuing unexpected reads', async () => {
  const {store, bucket, files, calls} = await fixture();
  await initialize(store);
  const manifest = JSON.parse(files.get('index.json'));
  const key = `records/${manifest.records['0-99']}.json`;
  files.set(key, Buffer.from('{}'));
  await assert.rejects(new R2Index(bucket).readIndex(), /corrupt/);
  manifest.records['0-99'] = '../untrusted';
  files.set('index.json', Buffer.from(JSON.stringify(manifest)));
  await assert.rejects(store.readIndex(), /reference/);
  assert.ok(calls.every(call => call.key === 'index.json' || /^(index\.bjson|(?:records|chunks)\/[a-f0-9]{64}\.b?json)$/.test(call.key)));
});
