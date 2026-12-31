import {createHash} from 'node:crypto';
import {blocked} from './blocklist.mjs';
import {checkDisplay, DisplayFileError, imagePath, readDisplay} from './display.mjs';
import {encodeTransport, transportPath} from './transport.mjs';

const commitMutation = `mutation PublishIndex($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit { oid signature { isValid wasSignedByGitHub } }
  }
}`;

function requireSha(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/i.test(value)) {
    throw new Error('Expected a full Git object SHA');
  }
  return value;
}

function requireIndexObject(index) {
  if (!index || typeof index !== 'object' || Array.isArray(index)) {
    throw new Error('Expected a JSON object in data:index.json');
  }
}

function validId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function validName(name) {
  return typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/i.test(name) &&
    !/\.git$/i.test(name);
}

function isPublic(repo) {
  return repo?.private === false && (repo.visibility === undefined || repo.visibility === 'public');
}

function repositoryProblem(repo) {
  if (!validId(repo?.id)) return 'Expected a positive integer repository ID.';
  if (!validName(repo.full_name)) return 'Expected full_name in owner/repository format.';
  if (!validId(repo.owner?.id)) return 'Expected a positive integer owner ID.';
  if (!Array.isArray(repo.topics) || repo.topics.some(topic => typeof topic !== 'string')) {
    return 'Expected topics to be an array of strings.';
  }
  if (repo.description !== null && typeof repo.description !== 'string') {
    return 'Expected description to be a string or null.';
  }
}

export async function readBytes(response, limit) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) break;
      chunks.push(chunk);
    }
  } catch {
    throw new Error('Could not read file from GitHub');
  }
  return size > limit ? null : Buffer.concat(chunks);
}

export function gitBlobSha(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function binaryFile(path, bytes) {
  return {path, contents: bytes.toString('base64')};
}

function referencedMedia(index) {
  const files = new Map();
  for (const entry of index.entries ?? []) {
    const display = checkDisplay(entry.display);
    if (display?.icon) files.set(display.icon, 'icon');
    if (display?.background && !files.has(display.background)) files.set(display.background, 'background');
  }
  return files;
}

export class GitHub {
  #repository;
  #token;
  #fetch;
  #published;
  media = new Map();
  displayWarnings = new Map();

  constructor({repository, token, fetchImpl = globalThis.fetch}) {
    if (!validName(repository)) {
      throw new TypeError('Expected a GitHub repository in owner/name format');
    }
    if (token && (typeof token !== 'string' || /[^\x21-\x7e]/.test(token))) {
      throw new TypeError('Invalid GitHub token');
    }
    this.#repository = repository;
    this.#token = token;
    this.#fetch = fetchImpl;
  }

  #repoPath(path) {
    if (typeof path !== 'string' || !path.startsWith('/') || /[?#\s]/.test(path) ||
        path.slice(1).split('/').some(part => !part || /^\.{1,2}$|[\\/\x00-\x1f]/.test(decodeURIComponent(part)))) {
      throw new TypeError('Expected a repository-relative GitHub API path');
    }
    return `/repos/${this.#repository}${path}`;
  }

  async #request(method, path, {query, body, raw = false, maxBytes} = {}) {
    if (!this.#token && method !== 'GET') throw new Error('GITHUB_TOKEN is required for writes');
    const url = new URL(`https://api.github.com${path}`);
    url.search = new URLSearchParams(query);
    const headers = {
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'User-Agent': 'craftengine-extension-indexes',
      'X-GitHub-Api-Version': '2026-03-10',
    };
    if (this.#token) headers.Authorization = `Bearer ${this.#token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const options = {
      method, headers, body: JSON.stringify(body),
      redirect: 'manual', signal: AbortSignal.timeout(30_000),
    };
    let response;
    try {
      response = await this.#fetch(url, options);
    } catch {
      // Transport errors may include the original request, including authorization.
      const reason = options.signal.aborted ? 'timed out' : 'failed before receiving a response';
      throw new Error(`GitHub ${method} ${path} ${reason}`);
    }
    if (!response.ok) {
      // Keep API responses and request bodies out of workflow logs.
      const error = new Error(`GitHub ${method} ${path} failed (HTTP ${response.status})`);
      error.status = response.status;
      const details = await response.json().catch(() => null);
      error.emptyRepository = response.status === 409 && /^(?:Git )?repository is empty\.?$/i.test(details?.message);
      throw error;
    }
    if (maxBytes) return readBytes(response, maxBytes);
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch {
      throw new Error(`Invalid JSON from GitHub ${method} ${path}`);
    }
  }

  async get(path, query = {}) {
    return this.#request('GET', this.#repoPath(path), {query});
  }

  async post(path, body) {
    return this.#request('POST', this.#repoPath(path), {body});
  }

  async patch(path, body) {
    return this.#request('PATCH', this.#repoPath(path), {body});
  }

  async *pages(path, query = {}) {
    for (let page = 1; ; page++) {
      const items = await this.get(path, {...query, per_page: 100, page});
      if (!Array.isArray(items)) throw new Error(`Expected an array from GitHub ${path}`);
      yield* items;
      if (items.length < 100) return;
    }
  }

  async searchTopic(topic) {
    if (typeof topic !== 'string' || !/^[a-z0-9][a-z0-9-]{0,49}$/.test(topic)) {
      throw new TypeError('Invalid GitHub topic');
    }
    const q = `topic:${topic} is:public fork:true`;
    const repositories = [];
    const ids = new Set();
    let received = 0;
    let total;
    for (let page = 1; ; page++) {
      const result = await this.#request('GET', '/search/repositories', {query: {q, page, per_page: 100}});
      total ??= result?.total_count;
      if (total > 1000) throw new Error('GitHub search exceeds the 1,000-result limit');
      if (!Number.isInteger(total) || total < 0 || result?.total_count !== total ||
          result.incomplete_results !== false || !Array.isArray(result.items) ||
          result.items.length !== Math.min(100, total - received)) {
        throw new Error('Incomplete GitHub search results');
      }
      // Count all rows for pagination, including repositories excluded below.
      received += result.items.length;
      for (const [row, repo] of result.items.entries()) {
        if (validId(repo?.id)) {
          if (ids.has(repo.id)) throw new Error('Duplicate GitHub search result');
          ids.add(repo.id);
        }
        const owner = typeof repo?.full_name === 'string' ? repo.full_name.split('/')[0] : '';
        if (blocked(owner, repo?.owner?.id) ||
            (typeof repo?.owner?.login === 'string' && blocked(repo.owner.login))) continue;
        const problem = repositoryProblem(repo);
        if (problem) {
          const ref = validId(repo?.id) ? `repository ID ${repo.id}` : `page ${page}, item ${row + 1}`;
          const prefix = process.env.GITHUB_ACTIONS === 'true' ? '::warning::' : '';
          console.warn(`${prefix}Skipped GitHub search result (${ref}). ${problem}`);
          continue;
        }
        if (isPublic(repo) && repo.topics.includes(topic)) repositories.push(repo);
      }
      if (received === total) break;
    }
    return repositories;
  }

  async ownerId(login) {
    if (!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(login)) throw new TypeError('Invalid GitHub login');
    const user = await this.#request('GET', `/users/${login}`);
    if (!validId(user?.id) || user.login?.toLowerCase() !== login.toLowerCase()) {
      throw new Error('Expected a matching GitHub owner');
    }
    return user.id;
  }

  async repository(entry) {
    const prefix = 'https://github.com/';
    const name = typeof entry?.url === 'string' && entry.url.startsWith(prefix) && entry.url.slice(prefix.length);
    const id = entry?.repositoryId;
    if (entry?.source !== 'github' || !validName(name) || (id !== undefined && !validId(id))) {
      throw new TypeError('Invalid GitHub repository entry');
    }

    // A previous owner/name can be reused by another project after a rename or transfer.
    const path = id === undefined ? `/repos/${name}` : `/repositories/${id}`;
    const repo = await this.#request('GET', path);
    const problem = repositoryProblem(repo);
    if (problem) throw new Error(`Expected matching public GitHub repository metadata. ${problem}`);
    if (!isPublic(repo) ||
        (id === undefined ? repo.full_name.toLowerCase() !== name.toLowerCase() : repo.id !== id)) {
      throw new Error('Expected matching public GitHub repository metadata');
    }
    return repo;
  }

  async display(repo) {
    this.displayWarnings.delete(repo?.id);
    if (!isPublic(repo) || !validName(repo.full_name)) throw new TypeError('Expected a public GitHub repository');
    // Omitting ref selects the source's default branch. Only validated local paths reach this callback.
    const file = async (path, maxBytes) => {
      const bytes = await this.#request('GET', `/repos/${repo.full_name}/contents/${path}`, {raw: true, maxBytes});
      if (bytes === null) throw new DisplayFileError(`The file exceeds ${maxBytes} bytes.`);
      return bytes;
    };
    let manifest;
    try {
      manifest = await file('craftengine-extension.json', 16 * 1024);
    } catch (error) {
      if (error.status === 404 || error.emptyRepository) return undefined;
      if (error instanceof DisplayFileError) {
        this.displayWarnings.set(repo.id, {manifest: 'craftengine-extension.json exceeds the 16 KiB limit.'});
        return undefined;
      }
      throw error;
    }
    const {display, media, warnings} = await readDisplay(manifest, file);
    if (Object.keys(warnings).length && validId(repo.id)) this.displayWarnings.set(repo.id, warnings);
    for (const [path, bytes] of media) this.media.set(path, bytes);
    return display;
  }

  async readIndex() {
    let ref;
    try {
      ref = await this.get('/git/ref/heads/data');
    } catch (error) {
      if (error.status === 404 || error.emptyRepository) return {sha: null, index: null};
      throw error;
    }
    // Resolve the branch just once so this content belongs to the exact head we later compare.
    const sha = requireSha(ref?.object?.sha);
    const index = await this.#request('GET', this.#repoPath('/contents/index.json'), {query: {ref: sha}, raw: true});
    requireIndexObject(index);
    this.#published = {sha, files: referencedMedia(index)};
    return {sha, index};
  }

  // The Contents API can transcode binary data. Compare the Git object ID from the root tree instead.
  async transportBlob(sha) {
    const {tree, truncated} = await this.get(`/git/trees/${requireSha(sha)}`);
    if (truncated || !Array.isArray(tree)) throw new Error('Incomplete Git tree for the index');
    const file = tree.find(entry => entry.path === transportPath);
    if (!file) return;
    if (file.type !== 'blob' || !Number.isSafeInteger(file.size) || file.size < 0) {
      throw new Error('Expected a Git blob for index.bjson');
    }
    return {sha: requireSha(file.sha), size: file.size};
  }

  // Backfill or re-encode the derived file without changing the approved JSON snapshot.
  async syncTransport(expectedHead, index) {
    const bytes = encodeTransport(index);
    const current = await this.transportBlob(expectedHead);
    if (current?.sha === gitBlobSha(bytes)) return;
    return this.#commitChanges(expectedHead, 'Sync compressed extension index', {
      additions: [binaryFile(transportPath, bytes)],
    });
  }

  async writeIndex(expectedHead, index, message, {updateTransport = true} = {}) {
    requireIndexObject(index);
    if (typeof message !== 'string' || !message.trim() || /[\r\n\0]/.test(message)) {
      throw new TypeError('Expected a single-line commit message');
    }
    const content = JSON.stringify(index, null, 2) + '\n';
    const path = 'index.json';
    // A monitor run may also hold images for pending reviews. Only publish new approved references.
    const previous = this.#published?.sha === expectedHead ? this.#published.files : null;
    const referenced = referencedMedia(index);
    const binaries = updateTransport ? [binaryFile(transportPath, encodeTransport(index))] : [];
    for (const [file, field] of referenced) {
      if (previous?.has(file)) continue;
      const bytes = this.media.get(file);
      if (!bytes && expectedHead !== null && !previous) continue;
      if (!bytes || imagePath(field, bytes) !== file) throw new Error('Missing or mismatched display image');
      binaries.push(binaryFile(file, bytes));
    }
    if (expectedHead === null) {
      // No base tree or parents. Leave identities and signing to the authenticated GitHub App.
      const files = [{path, mode: '100644', type: 'blob', content}];
      for (const file of binaries) {
        const blob = await this.post('/git/blobs', {encoding: 'base64', content: file.contents});
        files.push({path: file.path, mode: '100644', type: 'blob', sha: requireSha(blob?.sha)});
      }
      const tree = await this.post('/git/trees', {tree: files});
      const commit = await this.post('/git/commits', {message, tree: requireSha(tree?.sha), parents: []});
      const sha = requireSha(commit?.sha);
      await this.post('/git/refs', {ref: 'refs/heads/data', sha});
      return {sha, verified: commit.verification?.verified === true};
    }

    // A shared image stays live until its last reference is removed. The parent commit keeps the prior copy.
    const deletions = previous ? [...previous.keys()].filter(file => !referenced.has(file)).map(path => ({path})) : [];
    return this.#commitChanges(expectedHead, message, {
      additions: [binaryFile(path, Buffer.from(content)), ...binaries],
      ...(deletions.length && {deletions}),
    });
  }

  async #commitChanges(expectedHead, message, fileChanges) {
    const input = {
      branch: {repositoryNameWithOwner: this.#repository, branchName: 'data'},
      expectedHeadOid: requireSha(expectedHead),
      message: {headline: message},
      fileChanges,
    };
    const result = await this.#request('POST', '/graphql', {
      body: {query: commitMutation, variables: {input}},
    });
    if (result?.errors && (!Array.isArray(result.errors) || result.errors.length)) {
      throw new Error('GitHub GraphQL createCommitOnBranch failed');
    }
    const commit = result?.data?.createCommitOnBranch?.commit;
    const sha = requireSha(commit?.oid);
    const verified = commit.signature?.isValid === true && commit.signature.wasSignedByGitHub === true;
    return {sha, verified};
  }
}
