import {setTimeout as delay} from 'node:timers/promises';
import {blocked} from './blocklist.mjs';
import {DisplayFileError, readDisplay} from './display.mjs';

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

async function readBytes(response, limit) {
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

export class RateLimitError extends Error {
  constructor(retryAt, status = 429) {
    super('GitHub API rate limit reached');
    this.name = 'RateLimitError';
    this.status = status;
    this.retryAfterProvided = Number.isSafeInteger(retryAt);
    this.retryAt = this.retryAfterProvided ? retryAt : Date.now() + 60_000;
  }
}

function rateLimitMessage(message) {
  if (typeof message !== 'string') return false;
  return /\b(?:secondary rate limit|rate[- ]limited|abuse detection mechanism|too many requests)\b/i.test(message) ||
    /\b(?:rate limit (?:exceeded|reached)|exceeded (?:your |the )?(?:API )?rate limit)\b/i.test(message);
}

function deadlineFromSeconds(value, base = 0) {
  if (!/^\d+$/.test(value)) return 0;
  return new Date(base + Number(value) * 1000).getTime() || 0;
}

function checkRateLimit({status, headers}, result) {
  if (status !== 403 && status !== 429) return;
  const now = Date.now();
  const exhausted = headers.get('x-ratelimit-remaining') === '0';
  const after = headers.get('retry-after');
  const retry = / GMT$/i.test(after) ? Date.parse(after) : deadlineFromSeconds(after, now);
  if (status === 403 && !exhausted && !retry && !rateLimitMessage(result?.message)) return;

  // The primary reset header is also sent when quota remains. In that case only Retry-After applies.
  const reset = exhausted ? deadlineFromSeconds(headers.get('x-ratelimit-reset')) : 0;
  const retryAt = Math.max(retry || 0, reset);
  throw new RateLimitError(retryAt > now ? retryAt : undefined, status);
}

export class GitHub {
  #repository;
  #token;
  #fetch;
  #preferRaw;
  media = new Map();
  displayWarnings = new Map();

  constructor({repository, token, fetchImpl = globalThis.fetch, preferRaw = false}) {
    if (!validName(repository)) {
      throw new TypeError('Expected a GitHub repository in owner/name format');
    }
    if (token && (typeof token !== 'string' || /[^\x21-\x7e]/.test(token))) {
      throw new TypeError('Invalid GitHub token');
    }
    this.#repository = repository;
    this.#token = token;
    this.#fetch = fetchImpl;
    this.#preferRaw = preferRaw === true;
  }

  #repoPath(path) {
    if (typeof path !== 'string' || !path.startsWith('/') || /[?#\s]/.test(path) ||
        path.slice(1).split('/').some(part => !part || /^\.{1,2}$|[\\/\x00-\x1f]/.test(decodeURIComponent(part)))) {
      throw new TypeError('Expected a repository-relative GitHub API path');
    }
    return `/repos/${this.#repository}${path}`;
  }

  async #send(url, method = 'GET', headers = {}, body) {
    const path = url.pathname;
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
      const details = await response.json().catch(() => null);
      checkRateLimit(response, details);
      const error = new Error(`GitHub ${method} ${path} failed (HTTP ${response.status})`);
      error.status = response.status;
      error.emptyRepository = response.status === 409 && /^(?:Git )?repository is empty\.?$/i.test(details?.message);
      throw error;
    }
    return response;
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

    const response = await this.#send(url, method, headers, body);
    if (maxBytes) return readBytes(response, maxBytes);
    if (response.status === 204) return null;
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error(`Invalid JSON from GitHub ${method} ${path}`);
    }
    return result;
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
    const query = `topic:${topic} is:public fork:true`;
    const repositories = [];
    const ids = new Set();
    const stamp = seconds => new Date(seconds * 1000).toISOString().replace('.000Z', '+00:00');
    // Leave room for other searches in the same minute. GitHub can still ask
    // for a longer cooldown, in which case the scan will save a checkpoint.
    const budget = this.#token ? 25 : 9;
    let windowStart = Date.now(), requests = 0;
    const collect = async (start, end, q) => {
      let received = 0, total;
      for (let page = 1; ; page++) {
        if (requests >= budget) {
          const remaining = windowStart + 61_000 - Date.now();
          if (remaining > 0) await delay(remaining);
          windowStart = Date.now();
          requests = 0;
        }
        requests++;
        const result = await this.#request('GET', '/search/repositories', {query: {q, page, per_page: 100}});
        total ??= result?.total_count;
        if (!Number.isSafeInteger(total) || total < 0 || result?.total_count !== total ||
            result.incomplete_results !== false || !Array.isArray(result.items) ||
            result.items.length !== Math.min(100, total - received)) {
          throw new Error('Incomplete GitHub search results');
        }
        if (total > 1000) {
          // GitHub exposes at most 1,000 repositories per query. Split into
          // disjoint creation times and check both halves before returning.
          if (start >= end) throw new Error('GitHub search exceeds 1,000 repositories in one second');
          const sample = result.items.map(repo => Math.floor(Date.parse(repo?.created_at) / 1000))
            .filter(time => time >= start && time < end).sort((a, b) => a - b);
          const split = sample[Math.floor(sample.length / 2)] ?? Math.floor((start + end) / 2);
          const lower = await collect(start, split, `${query} created:${stamp(start)}..${stamp(split)}`);
          const upper = await collect(split + 1, end, `${query} created:${stamp(split + 1)}..${stamp(end)}`);
          if (lower + upper !== total) throw new Error('GitHub search results changed while partitioning');
          return total;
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
        if (received === total) return total;
      }
    };
    await collect(0, Math.ceil(Date.now() / 1000), query);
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

  async #displayFile(name, path, maxBytes, previous) {
    if (this.#preferRaw) {
      const url = new URL(`https://raw.githubusercontent.com/${name}/HEAD/${path}`);
      try {
        const response = await this.#send(url);
        return await readBytes(response, maxBytes);
      } catch (error) {
        if (error instanceof RateLimitError) throw error;
        if (error.status === 404) {
          // A stale Raw 404 must not remove an existing display without API confirmation.
          if (!previous) throw error;
        } else if (!error.status || error.status >= 500) {
          // Don't spend the rest of this scan timing out on the same host.
          this.#preferRaw = false;
          console.warn('GitHub Raw is unavailable. Using the Contents API for the rest of this scan.');
        } else throw error;
      }
    }
    return this.#request('GET', `/repos/${name}/contents/${path}`, {raw: true, maxBytes});
  }

  async display(repo, options) {
    this.displayWarnings.delete(repo?.id);
    if (!isPublic(repo) || !validName(repo.full_name)) throw new TypeError('Expected a public GitHub repository');
    // Only validated local paths reach this callback.
    const file = async (path, maxBytes) => {
      const bytes = await this.#displayFile(repo.full_name, path, maxBytes, options?.previous);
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
    const {display, media, warnings} = await readDisplay(manifest, file, options);
    if (Object.keys(warnings).length && validId(repo.id)) this.displayWarnings.set(repo.id, warnings);
    for (const [path, bytes] of media) this.media.set(path, bytes);
    return display;
  }
}
