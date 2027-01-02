import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import test from 'node:test';
import {GitHub, gitBlobSha, RateLimitError} from '../src/github.mjs';
import {withSource} from '../src/patch.mjs';
import {previewPath} from '../src/previews.mjs';
import {splitIndex} from '../src/storage.mjs';
import {encodeDirectory, encodeTransport, transportPath} from '../src/transport.mjs';

const repository = 'Owner/registry';
const token = 'test-token';
const topic = 'craftengine-extension';
const head = 'a'.repeat(40);
const sha = 'b'.repeat(40);
const blob = 'c'.repeat(40);
const index = {
  version: 1, transportVersion: 2, updatedAt: '2026-08-01T00:00:00.000Z',
  types: {plugin: {en: 'Plugin', 'zh-Hans': '插件'}}, entries: [],
};
const content = splitIndex(index).get('index.json');
const previousManifest = () => new Response(splitIndex({...index, updatedAt: '2026-07-31T00:00:00.000Z'}).get('index.json'));
const indexBytes = encodeTransport(index);
const compressed = indexBytes.toString('base64');
const rootSha = gitBlobSha(indexBytes);
const message = 'Update index';

function mock(responses, auth = token, preferRaw = false) {
  const calls = [];
  const github = new GitHub({
    repository, token: auth, preferRaw,
    async fetchImpl(url, options) {
      const {method, headers, body, redirect} = options;
      const {origin, pathname, searchParams} = new URL(url);
      assert.ok(origin === 'https://api.github.com' || (preferRaw && origin === 'https://raw.githubusercontent.com'));
      assert.equal(redirect, 'manual');
      assert.ok(options.signal instanceof AbortSignal);
      const response = responses[calls.length];
      assert.notEqual(response, undefined, `Unexpected request ${method} ${pathname}`);
      calls.push({method, origin, pathname, headers, query: Object.fromEntries(searchParams), body: body && JSON.parse(body)});
      if (response instanceof Error) throw response;
      return response instanceof Response ? response : Response.json(response);
    },
  });
  return {github, calls};
}

test('repository requests paginate individual items, encode parameters and send JSON writes', async () => {
  const items = Array.from({length: 101}, (_, id) => ({id}));
  const {github, calls} = mock([items.slice(0, 100), items.slice(100), {id: 10}, new Response(null, {status: 204})]);
  const query = {state: 'all', labels: 'extension & review'};
  assert.deepEqual(await Array.fromAsync(github.pages('/issues', query)), items);
  assert.deepEqual(calls[0].query, {...query, per_page: '100', page: '1'});
  assert.deepEqual(calls[1].query, {...query, per_page: '100', page: '2'});
  assert.equal(calls[0].pathname, '/repos/Owner/registry/issues');
  assert.equal(calls[0].headers.Authorization, `Bearer ${token}`);
  assert.deepEqual(await github.post('/issues', {title: 'Review'}), {id: 10});
  assert.equal(await github.patch('/issues/10', {state: 'closed'}), null);
  assert.deepEqual(calls.slice(2).map(({method, body}) => [method, body]), [
    ['POST', {title: 'Review'}], ['PATCH', {state: 'closed'}],
  ]);
});

test('unauthenticated previews are read-only and unsafe paths or inputs never reach fetch', async () => {
  const {github, calls} = mock([[]], null);
  await github.get('/issues');
  assert.equal(calls[0].headers.Authorization, undefined);
  await assert.rejects(github.post('/issues', {}), /GITHUB_TOKEN/);
  await assert.rejects(github.writeIndex(head, index, message), /GITHUB_TOKEN/);
  for (const path of ['https://example.org', '//example.org', '/../foo', '/%2e%2e/foo', '/foo\\..', '/foo?a']) {
    await assert.rejects(github.get(path), /relative/);
  }
  assert.throws(() => new GitHub({repository: 'Owner/..'}), /owner\/name/);
  await assert.rejects(github.searchTopic('test is:private'), /topic/);
  await assert.rejects(github.writeIndex('main', index, message), /SHA/);
  await assert.rejects(github.writeIndex(null, null, message), /JSON object/);
  assert.equal(calls.length, 1);
});

const repos = Array.from({length: 101}, (_, i) => ({
  id: i + 1, full_name: `Owner/Project-${i + 1}`, owner: {id: 3}, description: null,
  private: false, topics: [topic], fork: i === 100,
}));
const page = (items, total = items.length) => ({items, total_count: total, incomplete_results: false});

test('topic search includes forks and limits results to matching public repositories', async () => {
  const {github, calls} = mock([page(repos.slice(0, 100), 101), page(repos.slice(100), 101)]);
  assert.deepEqual(await github.searchTopic(topic), repos);
  assert.equal(calls[0].pathname, '/search/repositories');
  assert.deepEqual(calls[1].query, {q: `topic:${topic} is:public fork:true`, page: '2', per_page: '100'});
  const mixed = [repos[0], {...repos[1], private: true}, {...repos[2], topics: []}, {...repos[3], visibility: 'internal'}];
  assert.deepEqual(await mock([page(mixed)]).github.searchTopic(topic), [repos[0]]);
  assert.deepEqual(await mock([page([])]).github.searchTopic(topic), []);
});

test('invalid search rows are skipped without changing pagination or logging untrusted text', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const invalid = [{id: token}, {full_name: token}, {owner: null}, {topics: [null]}, {description: {value: token}}];
  const first = repos.slice(0, 100).map((repo, i) => ({...repo, ...invalid[i]}));
  const {github} = mock([page(first, 101), page(repos.slice(100), 101)]);
  assert.deepEqual(await github.searchTopic(topic), repos.slice(invalid.length));
  assert.equal(warn.mock.callCount(), invalid.length);
  for (const call of warn.mock.calls) assert.ok(!call.arguments[0].includes(token));
});

test('topic searches over 1,000 split by creation time and still verify every result', async () => {
  const items = Array.from({length: 1001}, (_, i) => ({
    ...repos[0], id: i + 1, full_name: `Owner/Plugin${i + 1}`,
    created_at: new Date(Date.UTC(2024, 0, 1, 0, 0, i)).toISOString(),
  }));
  const first = page(items.slice(449, 549), items.length);
  const pages = rows => Array.from({length: Math.ceil(rows.length / 100)}, (_, i) =>
    page(rows.slice(i * 100, i * 100 + 100), rows.length));
  const lower = pages(items.slice(0, 500)), upper = pages(items.slice(500));
  const {github, calls} = mock([first, ...lower, ...upper]);
  assert.deepEqual(await github.searchTopic(topic), items);
  assert.equal(calls.length, 12);
  assert.match(calls[1].query.q, /\.\.2024-01-01T00:08:19\+00:00$/);
  assert.match(calls[6].query.q, /created:2024-01-01T00:08:20\+00:00\.\./);
  await assert.rejects(mock([first, ...lower, ...pages(items.slice(501))]).github.searchTopic(topic), /changed/);
  await assert.rejects(mock([first, ...lower, ...pages(items.slice(499, 1000))]).github.searchTopic(topic), /Duplicate/);
  await assert.rejects(mock([first, ...lower, new Response(null, {status: 429})]).github.searchTopic(topic), RateLimitError);
});

test('search fails on timeouts, dropped items, duplicates or changes during pagination', async () => {
  for (const responses of [
    [{...page([]), incomplete_results: true}],
    [page([], 1001)],
    [page([], 1)],
    [page([repos[0], repos[0]])],
    [page(repos.slice(0, 100), 101), page([], 100)],
  ]) {
    await assert.rejects(mock(responses).github.searchTopic(topic), /search/i);
  }
});

const project = {source: 'github', url: 'https://github.com/Owner/project'};
const metadata = {
  id: 42, owner: {id: 3}, full_name: 'owner/Project', private: false, visibility: 'public', topics: [], description: null,
};

test('manual entries resolve case-insensitively, while stable IDs survive repository transfers', async () => {
  const moved = {...metadata, full_name: 'New-Owner/moved', owner: {id: 4}};
  const {github, calls} = mock([metadata, moved]);
  assert.deepEqual(await github.repository(project), metadata);
  assert.deepEqual(await github.repository({...project, repositoryId: 42}), moved);
  assert.deepEqual(calls.map(call => [call.method, call.pathname]), [
    ['GET', '/repos/Owner/project'], ['GET', '/repositories/42'],
  ]);
  await assert.rejects(mock([moved]).github.repository(project), /matching public/);
  await assert.rejects(mock([metadata]).github.repository({...project, repositoryId: 43}), /matching public/);
});

test('repository lookups reject ambiguous URLs and invalid IDs before fetching', async () => {
  const {github, calls} = mock([]);
  for (const url of [
    'http://github.com/Owner/project', 'https://github.com@example.org/Owner/project',
    'https://github.com/Owner/..', 'https://github.com/Owner/%70roject', 'https://github.com/Owner/x/../project',
    ...['/', '.git', '?q', '#frag', '/issues', '\\name'].map(suffix => project.url + suffix),
  ]) {
    await assert.rejects(github.repository({...project, url}), /Invalid GitHub/);
  }
  for (const repositoryId of [0, -1, null, '42', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(github.repository({...project, repositoryId}), /Invalid GitHub/);
  }
  await assert.rejects(github.repository({...project, source: 'external'}), /Invalid GitHub/);
  assert.equal(calls.length, 0);
});

test('repository metadata must be public, complete and unambiguous', async () => {
  for (const override of [
    {private: true}, {private: undefined}, {visibility: 'internal'}, {id: 0}, {owner: null},
    {owner: {id: '3'}}, {full_name: 'owner/..'}, {topics: null}, {topics: [null]},
    {description: undefined}, {description: 42},
  ]) {
    const {github} = mock([{...metadata, ...override}]);
    await assert.rejects(github.repository({...project, repositoryId: 42}), /matching public/);
  }
});

test('repository errors preserve HTTP status without following redirects, retrying names or logging bodies', async () => {
  for (const status of [301, 403, 404, 503]) {
    const response = Response.json({message: token}, {status, headers: {location: 'https://example.org'}});
    const {github, calls} = mock([response, metadata]);
    const entry = status === 301 ? project : {...project, repositoryId: 42};
    await assert.rejects(github.repository(entry), error => error.status === status && !error.stack.includes(token));
    assert.equal(calls.length, 1);
  }
});

const now = Date.parse('2026-08-01T00:00:00Z');
const reset = {'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 180)};

function limited(status, seconds) {
  return error => {
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.status, status);
    assert.equal(error.retryAfterProvided, seconds !== undefined);
    assert.equal(error.retryAt, now + (seconds ?? 60) * 1000);
    assert.ok(!error.stack.includes(token) && !JSON.stringify(error).includes(token));
    return true;
  };
}

const missing = () => new Response(null, {status: 404});

test('automatic scans fetch manifest, icon and background from public HEAD without credentials', async () => {
  const {default: sharp} = await import('sharp');
  const png = (width, height) => sharp({create: {width, height, channels: 3, background: '#223344'}}).png().toBuffer();
  const icon = await png(128, 128);
  const background = await png(900, 300);
  const previous = {icon: 'sha256:' + hash('sha256', icon), background: 'sha256:' + hash('sha256', background)};
  const manifest = {icon: 'images/Logo.png', background: 'banner.png'};
  const {github, calls} = mock([manifest, new Response(icon), new Response(background)], token, true);
  assert.deepEqual(await github.display(metadata, {previous}), previous);
  assert.deepEqual(calls.map(call => call.pathname), ['craftengine-extension.json', manifest.icon, manifest.background]
    .map(path => `/owner/Project/HEAD/${path}`));
  for (const call of calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.origin, 'https://raw.githubusercontent.com');
    assert.deepEqual(call.headers, {});
    assert.deepEqual(call.query, {});
  }
  const fallback = mock([manifest, missing(), new Response(icon), new Response(background)], token, true);
  assert.deepEqual(await fallback.github.display(metadata, {previous}), previous);
  assert.equal(fallback.calls[2].pathname, '/repos/owner/Project/contents/images/Logo.png');
  assert.equal(fallback.calls[2].headers.Authorization, `Bearer ${token}`);
});

test('Raw 404 for an existing display needs API confirmation while initial scans and manual reviews use one request', async () => {
  const previous = {accent: '#112233'};
  const first = mock([missing()], token, true);
  assert.equal(await first.github.display(metadata), undefined);
  assert.equal(first.calls.length, 1);
  assert.equal(first.calls[0].origin, 'https://raw.githubusercontent.com');
  const stale = mock([missing(), previous], token, true);
  assert.deepEqual(await stale.github.display(metadata, {previous}), previous);
  assert.equal(stale.calls[1].pathname, '/repos/owner/Project/contents/craftengine-extension.json');
  assert.equal(stale.calls[1].headers.Accept, 'application/vnd.github.raw+json');
  assert.equal(stale.calls[1].headers.Authorization, `Bearer ${token}`);
  const removed = mock([missing(), missing()], token, true);
  assert.equal(await removed.github.display(metadata, {previous}), undefined);
  assert.equal(removed.calls.length, 2);
  const review = mock([previous]);
  assert.deepEqual(await review.github.display(metadata, {previous}), previous);
  assert.equal(review.calls[0].origin, 'https://api.github.com');
  assert.equal(review.calls.length, 1);
});

test('Raw validation and size limits still apply to public manifests and their local files', async () => {
  const {github, calls} = mock([
    new Response(' '.repeat(16 * 1024 + 1)),
    {icon: 'icon.png', background: '../banner.png'},
    new Response(Buffer.alloc(5 * 1024 * 1024 + 1)),
  ], token, true);
  await assert.rejects(github.display({...metadata, private: true}), /public/);
  await assert.rejects(github.display({...metadata, full_name: 'owner/..'}), /public/);
  assert.equal(await github.display(metadata), undefined);
  assert.match(github.displayWarnings.get(metadata.id).manifest, /16 KiB/);
  assert.equal(await github.display(metadata), undefined);
  assert.match(github.displayWarnings.get(metadata.id).icon, /exceeds/);
  assert.match(github.displayWarnings.get(metadata.id).background, /Invalid background file path/);
  assert.equal(calls.length, 3);
});

test('a Raw outage switches this scan to verified API reads without repeating timeouts', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const previous = {accent: '#112233'};
  const broken = new ReadableStream({start(controller) { controller.error(new Error(token)); }});
  for (const failure of [new Error(token), new Response(broken), new Response(null, {status: 503})]) {
    const {github, calls} = mock([failure, previous, previous], token, true);
    assert.deepEqual(await github.display(metadata, {previous}), previous);
    assert.deepEqual(await github.display(metadata, {previous}), previous);
    assert.deepEqual(calls.map(call => call.origin),
      ['https://raw.githubusercontent.com', 'https://api.github.com', 'https://api.github.com']);
    assert.deepEqual(calls[0].headers, {});
  }
  assert.equal(warnings.mock.callCount(), 3);
});

test('Raw failures, redirects and throttled confirmations cannot erase a previous display', async t => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(Date, 'now', () => now);
  const previous = {accent: '#112233'};
  for (const responses of [
    [new Error(token), new Error(token)],
    [new Response(token, {status: 302, headers: {location: 'https://example.com/'}})],
    [new Response(token, {status: 503}), new Response(token, {status: 503})],
    [missing(), new Error(token)],
    [{icon: 'icon.png'}, new Error(token), new Error(token)],
  ]) {
    const {github, calls} = mock(responses, token, true);
    await assert.rejects(github.display(metadata, {previous}), error =>
      error.message.includes('GitHub GET') && !error.stack.includes(token));
    assert.equal(calls.length, responses.length);
  }
  for (const prefix of [[], [missing()], [new Error(token)], [{icon: 'icon.png'}]]) {
    const {github} = mock([...prefix, new Response(token, {status: 429, headers: reset})], token, true);
    await assert.rejects(github.display(metadata, {previous}), limited(429, 180));
  }
});

test('REST quota and Retry-After deadlines apply to reads, writes and raw files without immediate retries', async t => {
  t.mock.method(Date, 'now', () => now);
  const {github, calls} = mock([
    Response.json({message: token}, {status: 403, headers: reset}),
    new Response(token, {status: 429, headers: {'Retry-After': '17'}}),
    Response.json({message: token}, {status: 403, headers: {'Retry-After': new Date(now + 90_000).toUTCString()}}),
    new Response(null, {status: 429, headers: {...reset, 'Retry-After': '120'}}),
    new Response(null, {status: 429, headers: {...reset, 'Retry-After': '240'}}),
  ]);
  await assert.rejects(github.searchTopic(topic), limited(403, 180));
  await assert.rejects(github.post('/issues', {body: token}), limited(429, 17));
  await assert.rejects(github.patch('/issues/1', {body: token}), limited(403, 90));
  await assert.rejects(github.display(metadata), limited(429, 180));
  await assert.rejects(github.readIndex(), limited(429, 240));
  assert.equal(calls.length, 5);
});

test('secondary limits, absent deadlines and invalid retry hints use the one-minute fallback', async t => {
  t.mock.method(Date, 'now', () => now);
  for (const response of [
    new Response(token, {status: 429}),
    Response.json({message: `You have exceeded a secondary rate limit. ${token}`}, {status: 403}),
    Response.json({message: `API rate limit exceeded for ${token}`}, {status: 403}),
    Response.json({message: 'You have exceeded your API rate limit.'}, {status: 403}),
    Response.json({message: 'You have triggered an abuse detection mechanism.'}, {status: 403}),
    new Response(null, {status: 403, headers: {...reset, 'x-ratelimit-reset': 'invalid'}}),
    new Response(null, {status: 429, headers: {'Retry-After': new Date(now - 90_000).toUTCString()}}),
    new Response(null, {status: 429, headers: {'Retry-After': '9'.repeat(30)}}),
    new Response(null, {status: 429, headers: {'Retry-After': 'invalid', 'x-ratelimit-reset': reset['x-ratelimit-reset']}}),
  ]) {
    await assert.rejects(mock([response]).github.get('/issues'), limited(response.status));
  }
});

test('permission errors, unrelated failures and the last successful request are not deferred', async () => {
  const {github} = mock([
    Response.json({message: 'Resource not accessible by integration'}, {
      status: 403, headers: {...reset, 'x-ratelimit-remaining': '10'},
    }),
    new Response(null, {status: 503, headers: {'Retry-After': '30'}}),
    Response.json({errors: [{type: 'RATE_LIMITED'}]}, {headers: reset}),
  ]);
  for (const status of [403, 503]) {
    await assert.rejects(github.get('/issues'), error => error.status === status && !(error instanceof RateLimitError));
  }
  assert.deepEqual(await github.get('/contents/file.json'), {errors: [{type: 'RATE_LIMITED'}]});
});

test('GraphQL limits propagate even with HTTP 200, while regular mutation errors still fail normally', async t => {
  t.mock.method(Date, 'now', () => now);
  const {github, calls} = mock([
    previousManifest(),
    Response.json({errors: [{type: 'RATE_LIMITED', message: token}]}, {headers: reset}),
    {errors: [{type: 'FORBIDDEN'}, {extensions: {code: 'RATE_LIMITED'}, message: token}]},
    Response.json({errors: [{message: `You have exceeded a secondary rate limit. ${token}`}]},
      {headers: {'Retry-After': '25'}}),
    Response.json({errors: [{type: 'RATE_LIMITED'}]}, {status: 403}),
    Response.json(commitResult(null), {headers: reset}),
    previousManifest(),
    {errors: [{type: 'FORBIDDEN', message: token}]},
  ]);
  const publish = () => github.writeIndex(head, index, message, {updateTransport: false});
  await assert.rejects(publish(), limited(200, 180));
  await assert.rejects(publish(), limited(200));
  await assert.rejects(publish(), limited(200, 25));
  await assert.rejects(publish(), limited(403));
  assert.deepEqual(await publish(), {sha, verified: false});
  await assert.rejects(publish(), error => !(error instanceof RateLimitError) && error.message.includes('GraphQL'));
  assert.equal(calls.length, 8);
});

test('reads raw index.json from the resolved commit, never a moving branch', async () => {
  const {github, calls} = mock([{object: {sha: head}}, new Response(content)]);
  assert.deepEqual(await github.readIndex(), {sha: head, index});
  assert.equal(calls[0].pathname, '/repos/Owner/registry/git/ref/heads/data');
  assert.equal(calls[1].pathname, '/repos/Owner/registry/contents/index.json');
  assert.deepEqual(calls[1].query, {ref: head});
  assert.equal(calls[1].headers.Accept, 'application/vnd.github.raw+json');
});

test('only an absent ref or empty repository is treated as uninitialized', async () => {
  for (const response of [new Response(null, {status: 404}), Response.json({message: 'Git Repository is empty.'}, {status: 409})]) {
    assert.deepEqual(await mock([response]).github.readIndex(), {sha: null, index: null});
  }
  const ref = {object: {sha: head}};
  for (const responses of [
    [new Response(null, {status: 409})], [new Response(null, {status: 403})],
    [{object: {sha: 'data'}}],
    [ref, new Response(null, {status: 404})], [ref, new Response('{')], [ref, null], [ref, []],
  ]) {
    await assert.rejects(mock(responses).github.readIndex(), /HTTP|SHA|JSON/);
  }
});

const commitResult = signature => ({data: {createCommitOnBranch: {commit: {oid: sha, signature}}}});
const catalog = {
  ...index,
  // Leave two issue ranges even after the newest ten projects are inlined.
  entries: Array.from({length: 60}, (_, i) => ({
    issue: i < 48 ? i + 1 : 200 + (i - 48), revision: 1, types: ['plugin'], name: `Plugin ${i + 1}`,
    source: 'external', author: 'Owner', description: 'Approved', url: `https://example.org/plugin-${i + 1}`,
  })),
  removed: [{issue: 101, request: 102, urlHash: 'f'.repeat(64)}],
};
const records = splitIndex(catalog);
const directory = encodeDirectory(catalog);
const chunks = {path: 'chunks', type: 'tree', sha: 'd'.repeat(40)};
const media = {path: 'media', type: 'tree', sha: 'e'.repeat(40)};
const fileEntry = (path, bytes) => ({path, type: 'blob', sha: gitBlobSha(bytes), size: bytes.length});
const root = {tree: [fileEntry(transportPath, directory.get(transportPath)), chunks, media]};
const chunkTree = {
  tree: [...directory].slice(1).map(([path, bytes]) => fileEntry(path.slice('chunks/'.length), bytes)),
};
const addition = ([path, bytes]) => ({path, contents: Buffer.from(bytes).toString('base64')});

function snapshot(files) {
  const responses = [new Response(files.get('index.json'))];
  const rows = [...files].slice(1);
  while (rows.length) {
    const batch = rows.splice(0, 50).map(([, text], i) => [`row${i}`, {text, isTruncated: false}]);
    responses.push({data: {repository: Object.fromEntries(batch)}});
  }
  return responses;
}

test('record reads share one immutable head, batch 50 GraphQL aliases and cache only that head', async () => {
  const ref = {object: {sha: head}};
  const {github, calls} = mock([ref, ...snapshot(records), ref, {object: {sha}}, new Response(content)]);
  const original = await github.readIndex();
  assert.deepEqual(original, {sha: head, index: catalog});
  assert.equal(calls.length, 4);
  const paths = [...records.keys()].slice(1);
  for (const [i, request] of calls.slice(2).entries()) {
    assert.equal(request.method, 'POST');
    assert.equal(request.pathname, '/graphql');
    assert.equal(request.headers.Authorization, `Bearer ${token}`);
    const {query, variables} = request.body;
    assert.match(query, /query ReadIndexRows/);
    const batch = paths.slice(i * 50, (i + 1) * 50);
    assert.deepEqual(variables, {owner: 'Owner', name: 'registry',
      ...Object.fromEntries(batch.map((path, j) => [`row${j}`, `${head}:${path}`]))});
    for (const j of batch.keys()) {
      assert.ok(query.includes(`row${j}: object(expression: $row${j}) { ... on Blob { text isTruncated } }`));
    }
  }
  original.index.entries[0].name = 'edited by the caller';
  original.index.removed.length = 0;
  assert.deepEqual(await github.readIndex(), {sha: head, index: catalog});
  assert.equal(calls.length, 5);
  assert.deepEqual(await github.readIndex(), {sha, index});
  assert.equal(calls.length, 7);
  assert.deepEqual(calls.at(-1).query, {ref: sha});
});

test('missing, partial or rate-limited GraphQL batches fail without caching incomplete records', async t => {
  t.mock.method(Date, 'now', () => now);
  const ref = {object: {sha: head}};
  const small = {...index, entries: catalog.entries.slice(0, 1)};
  const files = splitIndex(small);
  const [, good] = snapshot(files);
  for (const bad of [
    {...good, errors: [{message: token}]}, {...good, errors: {message: token}}, {data: {repository: null}},
    ...[undefined, null, {}, {text: null, isTruncated: false}, {text: token}, {text: token, isTruncated: true}]
      .map(row0 => ({data: {repository: {row0}}})),
  ]) {
    const {github} = mock([ref, new Response(files.get('index.json')), bad, ref, ...snapshot(files)]);
    await assert.rejects(github.readIndex(), error => /GraphQL|blob/.test(error.message) && !error.stack.includes(token));
    assert.deepEqual((await github.readIndex()).index, small);
  }
  const [manifest, first] = snapshot(records);
  const {github, calls} = mock([ref, manifest, first, {errors: [{type: 'RATE_LIMITED', message: token}]}]);
  await assert.rejects(github.readIndex(), limited(200));
  assert.equal(calls.length, 4);
});

test('only tokenless previews fetch public record URLs, pinned to the commit with at most four in flight', async () => {
  const requests = [];
  const small = {...catalog, entries: catalog.entries.slice(0, 8)};
  const files = splitIndex(small);
  let active = 0, maximum = 0;
  const github = new GitHub({
    repository,
    async fetchImpl(url, {method, headers, redirect}) {
      assert.equal(method, 'GET');
      assert.equal(headers.Authorization, undefined);
      assert.equal(redirect, 'manual');
      if (url.hostname === 'api.github.com') {
        if (url.pathname.endsWith('/git/ref/heads/data')) return Response.json({object: {sha: head}});
        assert.ok(url.pathname.endsWith('/contents/index.json'));
        assert.equal(url.searchParams.get('ref'), head);
        return new Response(files.get('index.json'));
      }
      const prefix = `https://raw.githubusercontent.com/${repository}/${head}/`;
      assert.ok(url.href.startsWith(prefix));
      const path = url.href.slice(prefix.length);
      requests.push(path);
      maximum = Math.max(maximum, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return new Response(files.get(path));
    },
  });
  assert.deepEqual(await github.readIndex(), {sha: head, index: small});
  assert.deepEqual(requests, [...files.keys()].slice(1));
  assert.equal(maximum, 4);
});

test('rejects unsafe references and mixed manifest formats before requesting any record', async () => {
  const {entries, ...header} = index;
  for (const manifest of [index, {...index, projects: {}}, {...header, projects: {'../1@2': token}},
    {...header, projects: {}, removed: ['../1']}, {...header, projects: {'1@2': 'ok', '3@bad': token}}]) {
    const {github, calls} = mock([{object: {sha: head}}, manifest], null);
    await assert.rejects(github.readIndex(), /index.json|issue/);
    assert.equal(calls.length, 2);
  }
});

test('migration replaces files in one commit and shared images live until the last reference', async () => {
  const source = `media/${'a'.repeat(64)}.webp`;
  const bytes = Buffer.from('0000ftypavif');
  const icon = previewPath(bytes);
  function listing(issue, reviewed, delivered) {
    const entry = {
      issue, revision: 1, types: [], repositoryId: issue, source: 'github',
      url: `https://github.com/Owner/Plugin-${issue}`, name: `Plugin-${issue}`, author: 'Owner', description: '',
      display: {icon: reviewed},
    };
    return {...withSource(entry, 3, entry), display: {icon: delivered}};
  }
  const {transportVersion, ...legacy} = index;
  const before = {...legacy, entries: [1, 2].map(issue => listing(issue, source, source))};
  const shared = {...index, entries: [1, 2].map(issue => listing(issue, 'sha256:' + 'b'.repeat(64), icon))};
  const migrate = mock([
    {object: {sha: head}}, before, {tree: []}, commitResult(null), {object: {sha}},
  ]);
  assert.deepEqual(await migrate.github.readIndex(), {sha: head, index: before});
  migrate.github.media.set(icon, bytes);
  await migrate.github.writeIndex(head, shared, message);
  const changes = migrate.calls.at(-1).body.variables.input.fileChanges;
  assert.deepEqual(changes.deletions, [{path: source}]);
  assert.deepEqual(changes.additions, [...splitIndex(shared), ...encodeDirectory(shared), [icon, bytes]].map(addition));
  migrate.github.media.clear();
  const cached = await migrate.github.readIndex();
  assert.deepEqual(cached, {sha, index: shared});
  assert.equal(await migrate.github.writeIndex(sha, cached.index, message, {updateTransport: false}), undefined);
  assert.equal(migrate.calls.length, 5);
  for (const entries of [shared.entries.slice(0, 1), []]) {
    const {github, calls} = mock([{object: {sha: head}}, ...snapshot(splitIndex(shared)), {tree: []}, commitResult(null)]);
    await github.readIndex();
    await github.writeIndex(head, {...index, entries}, message);
    const deleted = calls.at(-1).body.variables.input.fileChanges.deletions.map(file => file.path);
    assert.deepEqual(deleted, entries.length ? ['entries/0-99/2.json'] : ['entries/0-99/1.json', 'entries/0-99/2.json', icon]);
  }
});

test('migration replaces the legacy JSON, creates all records and publishes all chunks in one commit', async () => {
  const {transportVersion, ...legacy} = catalog;
  const {github, calls} = mock([
    {object: {sha: head}}, legacy, {tree: [fileEntry(transportPath, Buffer.from('old format')), media]}, commitResult(null),
  ]);
  const state = await github.readIndex();
  assert.deepEqual(state, {sha: head, index: legacy});
  const next = {...state.index, transportVersion};
  await github.writeIndex(state.sha, next, message);
  assert.equal(calls.length, 4);
  assert.equal(calls[3].pathname, '/graphql');
  assert.equal(calls[3].body.variables.input.expectedHeadOid, head);
  assert.deepEqual(calls[3].body.variables.input.fileChanges, {additions: [...splitIndex(next), ...directory].map(addition)});
});

test('initial publication commits JSON, root and every chunk together before creating the branch', async () => {
  const blobs = [...directory.values()].map(bytes => ({sha: gitBlobSha(bytes)}));
  assert.ok(blobs.length > 2);
  const {github, calls} = mock([...blobs, {sha: head}, {sha, verification: {verified: true}}, {object: {sha}}]);
  assert.deepEqual(await github.writeIndex(null, catalog, message), {sha, verified: true});
  assert.deepEqual(calls.map(({method, pathname, body}) => [method, pathname, body]), [
    ...[...directory.values()].map(bytes => [
      'POST', '/repos/Owner/registry/git/blobs', {encoding: 'base64', content: bytes.toString('base64')},
    ]),
    ['POST', '/repos/Owner/registry/git/trees', {tree: [
      ...[...records].map(([path, content]) => ({path, mode: '100644', type: 'blob', content})),
      ...[...directory].map(([path, bytes]) => ({path, mode: '100644', type: 'blob', sha: gitBlobSha(bytes)})),
    ]}],
    ['POST', '/repos/Owner/registry/git/commits', {message, tree: head, parents: []}],
    ['POST', '/repos/Owner/registry/git/refs', {ref: 'refs/heads/data', sha}],
  ]);
  const unsigned = mock([{sha: rootSha}, {sha: head}, {sha}, {object: {sha}}, {object: {sha}}]);
  assert.deepEqual(await unsigned.github.writeIndex(null, index, message), {sha, verified: false});
  assert.deepEqual(await unsigned.github.readIndex(), {sha, index});
  assert.equal(unsigned.calls.length, 5);
  const wrong = mock([blobs[0], {sha: blob}]);
  await assert.rejects(wrong.github.writeIndex(null, catalog, message), /blob/i);
  assert.equal(wrong.calls.length, 2);
});

test('the next scan batch can reuse a thousand just-published records until the branch moves', async () => {
  const next = {...index, entries: Array.from({length: 1000}, (_, i) => ({
    ...catalog.entries[0], issue: i + 1, name: `Project ${i + 1}`, url: `https://example.org/${i + 1}`,
  }))};
  const expected = structuredClone(next);
  const {github, calls} = mock([
    previousManifest(), {tree: []}, commitResult(null), {object: {sha}}, {object: {sha}},
    {object: {sha: head}}, new Response(content),
  ]);
  await github.writeIndex(head, next, message);
  next.entries[0].name = 'modified after publish';
  const first = await github.readIndex();
  assert.deepEqual(first, {sha, index: expected});
  first.index.entries.pop();
  assert.deepEqual(await github.readIndex(), {sha, index: expected});
  assert.deepEqual(calls.slice(3).map(call => call.pathname), Array(2).fill('/repos/Owner/registry/git/ref/heads/data'));
  assert.deepEqual(await github.readIndex(), {sha: head, index});
  assert.equal(calls.length, 7);
});

test('transportBlob reads only the root, even for a directory with chunks and media', async () => {
  const {github, calls} = mock([root, {tree: [chunks, media]}]);
  assert.deepEqual(await github.transportBlob(head), {sha: root.tree[0].sha, size: root.tree[0].size});
  assert.equal(await github.transportBlob(sha), undefined);
  assert.deepEqual(calls.map(call => call.pathname), [head, sha].map(id => `/repos/Owner/registry/git/trees/${id}`));
});

test('transport sync writes only for a missing or changed blob at the observed head', async () => {
  const file = fileEntry(transportPath, indexBytes);
  const {github, calls} = mock([{tree: [file]}]);
  assert.equal(await github.syncTransport(head, index), undefined);
  assert.deepEqual(calls.map(call => call.pathname), [`/repos/Owner/registry/git/trees/${head}`]);
  for (const tree of [[], [{...file, sha: blob}]]) {
    const update = mock([{tree}, commitResult(null)]);
    assert.equal((await update.github.syncTransport(head, index)).sha, sha);
    assert.deepEqual(update.calls[1].body.variables.input.fileChanges.additions, [{path: transportPath, contents: compressed}]);
  }
  await assert.rejects(mock([{tree: [], truncated: true}]).github.syncTransport(head, index), /Incomplete/);
});

test('sync restores a missing chunk folder and verifies all published chunks with two shallow tree reads', async () => {
  const legacy = {tree: [fileEntry(transportPath, Buffer.from('old format')), media]};
  const migration = mock([legacy, commitResult(null)]);
  assert.equal((await migration.github.syncTransport(head, catalog)).sha, sha);
  const {expectedHeadOid, fileChanges} = migration.calls[1].body.variables.input;
  assert.equal(expectedHeadOid, head);
  assert.deepEqual(fileChanges, {additions: [...directory].map(addition)});

  const {github, calls} = mock([root, chunkTree]);
  assert.equal(await github.syncTransport(sha, catalog), undefined);
  assert.deepEqual(calls.map(({pathname, query}) => [pathname, query]), [
    [`/repos/Owner/registry/git/trees/${sha}`, {}],
    [`/repos/Owner/registry/git/trees/${chunks.sha}`, {}],
  ]);
});

test('sync repairs missing and incorrect chunk blobs even when the root is unchanged', async () => {
  const [, bad, ...rest] = chunkTree.tree;
  const damaged = {tree: [{...bad, sha: blob}, ...rest]};
  const {github, calls} = mock([root, damaged, commitResult(null)]);
  await github.syncTransport(head, catalog);
  assert.equal(calls[2].body.variables.input.expectedHeadOid, head);
  assert.deepEqual(calls[2].body.variables.input.fileChanges, {additions: [...directory].slice(1, 3).map(addition)});
});

test('sync prunes only unreferenced generated blobs, leaving unrelated paths and subtrees alone', async () => {
  const obsolete = fileEntry(`${'f'.repeat(64)}.bjson`, Buffer.from('stale'));
  const others = [
    'notes.bjson', `${'a'.repeat(63)}.bjson`, `${'A'.repeat(64)}.bjson`, `${'a'.repeat(64)}.json`,
    `nested/${obsolete.path}`, `../${obsolete.path}`,
  ].map(path => ({...obsolete, path}));
  const tree = [...chunkTree.tree, ...others, obsolete, {...media, path: '0'.repeat(64) + '.bjson'}];
  const {github, calls} = mock([root, {tree}, commitResult(null)]);
  await github.syncTransport(head, catalog);
  assert.deepEqual(calls[2].body.variables.input.fileChanges, {deletions: [{path: `chunks/${obsolete.path}`}]});
});

test('an edit commits JSON, new chunks and root atomically, reusing unchanged chunks', async () => {
  const next = structuredClone(catalog);
  next.entries[0].name = 'Renamed plugin';
  next.entries[0].revision++;
  const files = encodeDirectory(next);
  const changed = [...files].filter(([path, bytes]) => !directory.get(path)?.equals(bytes));
  const removed = [...directory.keys()].filter(path => !files.has(path));
  assert.ok(changed.length > 1 && changed.length < files.size);
  assert.ok(removed.length);
  const {github, calls} = mock([{object: {sha: head}}, ...snapshot(records), root, chunkTree, commitResult(null)]);
  await github.readIndex();
  await github.writeIndex(head, next, message);
  assert.equal(calls.length, 7);
  const mutation = calls.at(-1);
  assert.equal(mutation.pathname, '/graphql');
  assert.equal(mutation.body.variables.input.expectedHeadOid, head);
  assert.deepEqual(mutation.body.variables.input.fileChanges, {
    additions: [...[...splitIndex(next)].slice(0, 2), ...changed].map(addition),
    deletions: removed.map(path => ({path})),
  });
});

test('tracking-only writes touch just one row and no-op writes send no mutation', async () => {
  const project = {
    ...catalog.entries[0], source: 'github', repositoryId: 1,
    url: 'https://github.com/Owner/Plugin', name: 'Plugin',
  };
  const before = {...index, entries: [withSource(project, 3, project), catalog.entries[1]]};
  const {github, calls} = mock([{object: {sha: head}}, ...snapshot(splitIndex(before)), commitResult(null)]);
  const {index: next} = await github.readIndex();
  assert.equal(await github.writeIndex(head, next, message, {updateTransport: false}), undefined);
  next.entries[0] = withSource(project, 3, {...project, description: 'Changed upstream'});
  await github.writeIndex(head, next, message, {updateTransport: false});
  assert.equal(calls.length, 4);
  const path = 'entries/0-99/1.json';
  assert.deepEqual(calls.at(-1).body.variables.input.fileChanges, {additions: [addition([path, splitIndex(next).get(path)])]});
});

test('removing and restoring projects deletes only the corresponding records from the observed manifest', async () => {
  const restored = {...catalog.entries[0], issue: 101, url: 'https://example.org/restored'};
  const next = {
    ...catalog, entries: [...catalog.entries.slice(1), restored],
    removed: [{issue: 1, request: 103, urlHash: 'a'.repeat(64)}],
  };
  const {github, calls} = mock([{object: {sha: head}}, ...snapshot(records), {tree: []}, commitResult(null)]);
  await github.readIndex();
  await github.writeIndex(head, next, message);
  const files = splitIndex(next);
  const {additions, deletions} = calls.at(-1).body.variables.input.fileChanges;
  const changed = ['index.json', 'entries/100-199/101.json', 'removed/0-99/1.json'];
  assert.deepEqual(additions.filter(file => file.path.endsWith('.json')), changed.map(path => addition([path, files.get(path)])));
  assert.deepEqual(deletions, [{path: 'entries/0-99/1.json'}, {path: 'removed/100-199/101.json'}]);
});

test('incomplete trees and malformed Git objects stop publication before any mutation', async () => {
  for (const responses of [
    [{tree: [{...chunks, type: 'blob'}]}],
    [{tree: [{...chunks, sha: 'data'}]}],
    [{tree: [{...root.tree[0], type: 'tree'}]}],
    [root, {tree: [], truncated: true}],
    [root, {tree: null}],
    ...[{type: 'tree'}, {size: -1}, {sha: 'main'}].map(override =>
      [root, {tree: [{...chunkTree.tree[0], ...override}]}]),
  ]) {
    const {github, calls} = mock([previousManifest(), ...responses]);
    await assert.rejects(github.writeIndex(head, catalog, message), /tree|blob|SHA/);
    assert.ok(calls.every(({method}) => method === 'GET'));
  }
});

test('updates require the observed head and check the reported GitHub signature', async () => {
  const {github, calls} = mock([previousManifest(), {tree: []}, commitResult({isValid: true, wasSignedByGitHub: true})]);
  assert.deepEqual(await github.writeIndex(head, index, message), {sha, verified: true});
  assert.deepEqual(calls[0].query, {ref: head});
  assert.equal(calls[2].pathname, '/graphql');
  assert.equal(calls[2].method, 'POST');
  assert.match(calls[2].body.query, /createCommitOnBranch/);
  assert.match(calls[2].body.query, /signature \{ isValid wasSignedByGitHub \}/);
  assert.deepEqual(calls[2].body.variables.input, {
    branch: {repositoryNameWithOwner: repository, branchName: 'data'},
    expectedHeadOid: head,
    message: {headline: message},
    fileChanges: {additions: [
      {path: 'index.json', contents: Buffer.from(content).toString('base64')},
      {path: transportPath, contents: compressed},
    ]},
  });
  for (const signature of [null, {isValid: false, wasSignedByGitHub: true}, {isValid: true, wasSignedByGitHub: false}]) {
    const result = await mock([previousManifest(), {tree: []}, commitResult(signature)]).github.writeIndex(head, index, message);
    assert.equal(result.verified, false);
  }
});

test('HTTP and GraphQL errors stop publication without force updates or response data in logs', async () => {
  const collision = mock([{sha: rootSha}, {sha: head}, {sha}, Response.json({message: token}, {status: 422})]);
  await assert.rejects(collision.github.writeIndex(null, index, message), error =>
    error.status === 422 && !error.message.includes(token));
  assert.equal(collision.calls.length, 4);
  const stale = mock([previousManifest(), {tree: []}, {...commitResult(null), errors: [{message: token}]}, {object: {sha: head}}]);
  await assert.rejects(stale.github.writeIndex(head, index, message), error =>
    error.message.includes('GraphQL') && !error.message.includes(token));
  assert.equal((await stale.github.readIndex()).index.updatedAt, '2026-07-31T00:00:00.000Z');
  assert.equal(stale.calls.length, 4);
});

test('transport failures cannot expose authorization headers', async () => {
  const github = new GitHub({
    repository, token,
    async fetchImpl(url, options) {
      throw new Error(JSON.stringify(options.headers));
    },
  });
  await assert.rejects(github.readIndex(), error =>
    error.message.includes('GitHub GET') && !error.stack.includes(token));
});

test('numeric owner blocks can be checked without requesting project metadata', async () => {
  const {github, calls} = mock([{login: 'Owner', id: 77}, {login: 'other', id: 88}]);
  assert.equal(await github.ownerId('owner'), 77);
  assert.equal(calls[0].pathname, '/users/owner');
  await assert.rejects(github.ownerId('owner'), /matching GitHub owner/);
  await assert.rejects(github.ownerId('bad/path'), /login/);
  assert.equal(calls.length, 2);
});
