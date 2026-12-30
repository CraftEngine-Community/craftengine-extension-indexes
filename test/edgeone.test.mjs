import assert from 'node:assert/strict';
import test from 'node:test';
import {purgeIndex, waitForIndex} from '../src/edgeone.mjs';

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

test('only a matching Raw file for the current data commit can trigger a purge', async () => {
  const api = {
    get: async () => ({object: {sha: 'current'}}),
    readTransport: async () => Buffer.from('new'),
  };
  const replies = ['old', 'new'];
  const get = async () => new Response(replies.shift());
  assert.equal(await waitForIndex(api, 'origin', 'current', get, async () => {}), 'current');
  assert.equal(replies.length, 0);
  assert.equal(await waitForIndex(api, 'origin', 'previous', async () => new Response('new')), undefined);
});
