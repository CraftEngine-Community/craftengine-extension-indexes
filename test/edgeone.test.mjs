import assert from 'node:assert/strict';
import test from 'node:test';
import {purgeIndex, waitForIndex} from '../src/edgeone.mjs';

const base = 'https://r2.example.org/extensions';
const source = `${base}/index.bjson`;
const mirror = 'https://craftengine-extension-indexes.gtemc.cn/index.bjson';
const config = {
  R2_PUBLIC_BASE_URL: base,
  EDGEONE_ZONE_ID: 'zone-example', TENCENT_SECRET_ID: 'example-id', TENCENT_SECRET_KEY: 'example',
};
const bytes = Buffer.from([0, 0xff, 0x80]);
const hash = 'f742b965f156c10374bc23aea96e3a8aff8facd6fc079defeaa30219ad86f211';
const automatic = {R2_PUBLIC_BASE_URL: base, CONFIGURED: 'true', PUBLISHED_HASH: hash};
const manual = {R2_PUBLIC_BASE_URL: base, CONFIGURED: 'true', MANUAL_REFRESH: 'true'};
const noDelay = async () => {};

test('the signed purge only targets the fixed public index URL', async t => {
  t.mock.method(Date, 'now', () => 1767225600000);
  const send = t.mock.fn(async () => Response.json({Response: {JobId: 'job-1', FailedList: []}}));
  await purgeIndex(config, send);
  const [url, request] = send.mock.calls[0].arguments;
  assert.equal(url, 'https://teo.tencentcloudapi.com/');
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'error');
  assert.equal(request.headers['X-TC-Action'], 'CreatePurgeTask');
  assert.equal(request.headers['X-TC-Version'], '2022-09-01');
  assert.deepEqual(JSON.parse(request.body), {
    ZoneId: 'zone-example', Type: 'purge_url', Targets: [mirror],
  });
  assert.equal(request.headers.Authorization, 'TC3-HMAC-SHA256 Credential=example-id/2026-01-01/teo/tc3_request, ' +
    'SignedHeaders=content-type;host;x-tc-action, Signature=9de626b0a733dc0a9b1344efe1dd746d0be4b1a1c75a11bd835b6573ba45ca66');
  await assert.rejects(purgeIndex({...config, EDGEONE_ZONE_ID: '*'}, send), /EDGEONE_ZONE_ID/);
  assert.equal(send.mock.callCount(), 1);
});

test('HTTP success with a rejected purge is not treated as a submitted task', async () => {
  const rejected = {JobId: 'job-2', FailedList: [{Reason: 'invalid target'}]};
  await assert.rejects(purgeIndex(config, async () => Response.json({Response: rejected})), /rejected the index URL/);
  await assert.rejects(purgeIndex(config, async () => {
    throw new Error('sensitive transport details');
  }), {message: 'Could not complete the EdgeOne purge request.'});
});

test('refreshes require credentials and a distinct R2 origin', async t => {
  const send = t.mock.fn();
  await assert.rejects(waitForIndex('origin', {...automatic, CONFIGURED: 'false'}, send), /secrets/);
  await assert.rejects(purgeIndex({...config, TENCENT_SECRET_ID: ''}, send), /credentials/);
  for (const url of ['http://invalid.test', new URL(mirror).origin, 'https://craftengine-extension-indexes.gtemc.cn./extensions']) {
    const vars = {R2_PUBLIC_BASE_URL: url, R2_EDGEONE_ENABLED: 'true'};
    await assert.rejects(waitForIndex('origin', {...manual, ...vars}, send), /R2_PUBLIC_BASE_URL/);
    await assert.rejects(purgeIndex({...config, ...vars}, send), /R2_PUBLIC_BASE_URL/);
  }
  assert.equal(send.mock.callCount(), 0);
});

test('automatic refreshes and post-purge checks require a lowercase 64-digit hash', async t => {
  const get = t.mock.fn();
  for (const invalid of [undefined, '', hash.toUpperCase(), hash.slice(1), 'g'.repeat(64)]) {
    await assert.rejects(waitForIndex('origin', {...automatic, PUBLISHED_HASH: invalid}, get), /SHA-256/);
  }
  await assert.rejects(waitForIndex('verify', manual, get), /SHA-256/);
  assert.equal(get.mock.callCount(), 0);
});

test('automatic and manual refreshes use the SHA-256 of unmodified R2 bytes when the mirror is stale', async t => {
  for (const env of [automatic, manual]) {
    const get = t.mock.fn(async url => new Response(url === source ? bytes : 'old'));
    const ready = await waitForIndex('origin', {...env, R2_PUBLIC_BASE_URL: base + '/'}, get, noDelay);
    assert.equal(ready, hash);
    assert.deepEqual(get.mock.calls.map(call => call.arguments[0]), [source, mirror]);
    for (const {arguments: [, options]} of get.mock.calls) {
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers, undefined);
    }
  }
});

test('an outdated automatic refresh stops at the first successful R2 read', async t => {
  const get = t.mock.fn(async () => new Response('newer'));
  assert.equal(await waitForIndex('origin', automatic, get, noDelay), undefined);
  assert.deepEqual(get.mock.calls.map(call => call.arguments[0]), [source]);
});

test('unchanged mirror bytes skip both automatic and manual purges', async t => {
  const get = t.mock.fn(async () => new Response(bytes));
  for (const env of [automatic, manual]) {
    assert.equal(await waitForIndex('origin', env, get, noDelay), undefined);
  }
  assert.deepEqual(get.mock.calls.map(call => call.arguments[0]), [source, mirror, source, mirror]);
});

test('a failed R2 read is retried and a cached mirror error can be purged', async t => {
  const replies = [new Response(null, {status: 503}), new Response(bytes), new Response(null, {status: 404})];
  const get = t.mock.fn(async () => replies.shift());
  assert.equal(await waitForIndex('origin', automatic, get, noDelay), hash);
  assert.deepEqual(get.mock.calls.map(call => call.arguments[0]), [source, source, mirror]);
});

test('invalid public reads never give a manual refresh a hash to purge', async t => {
  const replies = [new Response('error', {status: 503}), new Response(''), new Response(Buffer.alloc(16 * 1024 * 1024 + 1))];
  const get = t.mock.fn(async () => replies.shift());
  await assert.rejects(waitForIndex('origin', manual, get, noDelay), /Could not read index.bjson from R2/);
  assert.equal(replies.length, 0);
  assert.ok(get.mock.calls.every(call => call.arguments[0] === source));
});

test('verification waits for a matching mirror and abandons a revision replaced on R2', async t => {
  for (const [latest, result] of [[bytes, hash], ['newer', undefined]]) {
    const replies = [bytes, 'old', latest, bytes];
    const get = t.mock.fn(async () => new Response(replies.shift()));
    assert.equal(await waitForIndex('verify', {...manual, PUBLISHED_HASH: hash}, get, noDelay), result);
    assert.deepEqual(get.mock.calls.map(call => call.arguments[0]),
      result ? [source, mirror, source, mirror] : [source, mirror, source]);
  }
});

test('a mirror that stays stale fails verification after bounded retries', async () => {
  const get = async url => new Response(url === source ? bytes : 'old');
  await assert.rejects(waitForIndex('verify', automatic, get, noDelay), /could not be verified/);
});
