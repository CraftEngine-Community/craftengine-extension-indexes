import assert from 'node:assert/strict';
import test from 'node:test';
import {purgeIndex, waitForIndex} from '../src/edgeone.mjs';
import {gitBlobSha} from '../src/github.mjs';

const config = {EDGEONE_ZONE_ID: 'zone-example', TENCENT_SECRET_ID: 'example-id', TENCENT_SECRET_KEY: 'example'};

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
    ZoneId: 'zone-example', Type: 'purge_url', Targets: ['https://craftengine-extension-indexes.gtemc.cn/index.bjson'],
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

const bytes = Buffer.from([0, 0xff, 0x80]);
const blob = {sha: gitBlobSha(bytes), size: bytes.length};

test('only a matching Raw file for the current data commit can trigger a purge', async () => {
  const api = {
    get: async path => path.startsWith('/git/commits/') ? {parents: []} : {object: {sha: 'current'}},
    transportBlob: async sha => sha === 'previous' ? {...blob, sha: 'old'} : blob,
  };
  const replies = ['old', bytes];
  const get = async () => new Response(replies.shift());
  assert.equal(await waitForIndex(api, 'origin', 'current', get, async () => {}), 'current');
  assert.equal(replies.length, 0);
  assert.equal(await waitForIndex(api, 'origin', 'previous', async () => new Response(bytes)), undefined);
});

test('an unchanged blob skips automatic polling but allows a manual refresh and verification', async t => {
  const api = {
    get: async path => path === '/git/commits/current' ? {parents: [{sha: 'previous'}]} : {object: {sha: 'current'}},
    transportBlob: async () => blob,
  };
  const get = t.mock.fn(async () => new Response(bytes));
  assert.equal(await waitForIndex(api, 'origin', 'current', get), undefined);
  assert.equal(get.mock.callCount(), 0);
  assert.equal(await waitForIndex(api, 'origin', '', get), 'current');
  assert.equal(await waitForIndex(api, 'verify', 'current', get, async () => {}), 'current');
});
