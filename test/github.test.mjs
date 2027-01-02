import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import test from 'node:test';
import {GitHub, RateLimitError} from '../src/github.mjs';

const repository = 'Owner/registry';
const token = 'test-token';
const topic = 'craftengine-extension';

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
  for (const path of ['https://example.org', '//example.org', '/../foo', '/%2e%2e/foo', '/foo\\..', '/foo?a']) {
    await assert.rejects(github.get(path), /relative/);
  }
  assert.throws(() => new GitHub({repository: 'Owner/..'}), /owner\/name/);
  await assert.rejects(github.searchTopic('test is:private'), /topic/);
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
  await assert.rejects(github.get('/issues'), limited(429, 240));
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

test('transport failures cannot expose authorization headers', async () => {
  const github = new GitHub({
    repository, token,
    async fetchImpl(url, options) {
      throw new Error(JSON.stringify(options.headers));
    },
  });
  await assert.rejects(github.get('/issues'), error =>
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
