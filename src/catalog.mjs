import {hash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {trackingFor} from './patch.mjs';
import {approvedEntry} from './previews.mjs';
import {checkCommunity, checkDisplay, checkTranslations, filterCommunity, filterTranslations} from './display.mjs';
import {listingText} from './text.mjs';
import {transportVersion} from './transport.mjs';

export const topic = 'craftengine-extension';

function text(value, field, max, required = true) {
  if (typeof value !== 'string' || (required && !value.trim()) || value.length > max ||
      /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Invalid ${field} (expected ${required ? '1' : '0'}–${max} characters)`);
  }
  return value.trim();
}

export function checkTypes(types) {
  if (!types || typeof types !== 'object' || Array.isArray(types) || !Object.keys(types).length) {
    throw new Error('types.json must contain at least one type');
  }
  for (const [slug, labels] of Object.entries(types)) {
    if (slug === topic || !/^[a-z0-9][a-z0-9-]{0,49}$/.test(slug)) {
      throw new Error(`Invalid topic name: ${slug}`);
    }
    for (const locale of ['en', 'zh-Hans']) text(labels?.[locale], `${slug}.${locale}`, 80);
  }
  return types;
}

export function parseTypes(input, types, warnings) {
  if (typeof input !== 'string') throw new Error('Expected a comma-separated list of type IDs.');
  const values = [...new Set(input.toLowerCase().split(/[\s,，]+/).filter(Boolean))];
  const known = values.filter(value => Object.hasOwn(types, value));
  if (known.length !== values.length) {
    const choices = Object.keys(types).join(', ');
    if (!warnings || !known.length) throw new Error(`Unknown type. Choose from ${choices} or leave the field blank.`);
    warnings.types = `Only registered type IDs are accepted. Choose from ${choices}.`;
  }
  return known;
}

function githubSource(input) {
  const path = input.replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '');
  const [owner, repo, extra] = path.split('/');
  if (extra !== undefined || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(owner) ||
      !repo || !/^[a-z0-9._-]{1,100}$/i.test(repo) || /\.git$/i.test(repo) || repo === '.' || repo === '..') {
    throw new Error('Expected owner/repo or https://github.com/owner/repo');
  }
  return {name: repo, author: owner, url: `https://github.com/${owner}/${repo}`};
}

function externalSource(input) {
  const githubGuide = `For GitHub repositories, add \`${topic}\` under **About → Topics** for automatic discovery.`;
  if (!/^https:\/\/[^/\\\s]/i.test(input) || input.includes('\\') || !URL.canParse(input)) {
    throw new Error(`Invalid source. Enter a full HTTPS project URL. ${githubGuide}`);
  }
  const url = new URL(input);
  if (/(^|\.)github\.com\.*$/i.test(url.hostname)) throw new Error(githubGuide);
  if (url.username || url.password) throw new Error('Use an HTTPS project page without credentials.');
  return text(url.href, 'source URL', 2048);
}

function parseTranslations(value) {
  if (typeof value === 'string') {
    if (!value.trim()) return;
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error('Translations must be a JSON object.');
    }
  }
  return checkTranslations(value);
}

export function manualEntry(source, input, types, warnings) {
  const location = text(input.source, 'source', 2048);
  const github = source === 'github' ? githubSource(location) : null;
  if (!github && source !== 'external') throw new Error('Invalid platform. Use github or external.');
  const url = github?.url ?? externalSource(location);
  const label = (value, field, fallback = '') => {
    if (value === undefined || (typeof value === 'string' && !value.trim())) value = fallback;
    try {
      return listingText(value, field, warnings, field, field === 'name');
    } catch (error) {
      if (!warnings || field === 'name') throw new Error(`Invalid ${field}. ${error.message}`);
      warnings[field] = error.message;
      return '';
    }
  };
  const name = label(input.name, 'name', github?.name);
  const selected = parseTypes(input.types ?? '', types, warnings);
  const translations = warnings ? filterTranslations(input.translations, warnings) : parseTranslations(input.translations);
  return {
    source, url, name,
    author: label(input.author, 'author', github?.author),
    description: label(input.description, 'description'),
    ...(translations && {translations}),
    ...(warnings ? filterCommunity(input, warnings) : checkCommunity(input)),
    types: selected,
  };
}

export function manualSubmission(source, input, types) {
  const warnings = {};
  const entry = manualEntry(source, input, types, warnings);
  return {entry, ...(Object.keys(warnings).length && {warnings})};
}

export function repositoryEntry(repo, types, warnings = {}) {
  if (repo.private !== false || !Array.isArray(repo.topics) || !Number.isSafeInteger(repo.id) || repo.id <= 0) {
    throw new Error('Expected a public repository');
  }
  let description = '';
  try {
    description = listingText(repo.description ?? '', 'description', warnings, 'githubDescription', false);
  } catch (error) {
    warnings.githubDescription = error.message;
  }
  return {
    source: 'github',
    ...githubSource(repo.full_name),
    repositoryId: repo.id,
    description,
    types: Object.keys(types).filter(key => repo.topics.includes(key)),
  };
}

export function discoveredEntry(repo, types, warnings) {
  if (!repo.topics?.includes(topic)) throw new Error('Missing craftengine-extension topic');
  return repositoryEntry(repo, types, warnings);
}

// Issue bodies remain editable after submission.
export function checkEntry(entry, types) {
  if (!Array.isArray(entry?.types) || entry.types.some(value => typeof value !== 'string')) {
    throw new Error('Invalid types array');
  }
  const normalized = parseTypes(entry.types.join(' '), types);
  if (JSON.stringify(normalized) !== JSON.stringify(entry.types)) throw new Error('Invalid types array');
  const {source, url, name, author, description, repositoryId} = entry;
  if (source !== 'github' && source !== 'external') throw new Error('Invalid source kind');
  text(url, 'url', 2048);
  if (url !== (source === 'github' ? githubSource(url).url : externalSource(url))) {
    throw new Error('Invalid project URL');
  }
  const translations = checkTranslations(entry.translations);
  const result = {
    source, url,
    name: listingText(name, 'name'),
    author: listingText(author, 'author', undefined, 'author', false),
    description: listingText(description, 'description', undefined, 'description', false),
    ...(translations && {translations}),
    ...checkCommunity(entry),
    types: normalized,
  };
  if (repositoryId !== undefined) {
    if (source !== 'github' || !Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
      throw new Error('Invalid GitHub repository ID');
    }
    result.repositoryId = repositoryId;
  }
  if (entry.display !== undefined) {
    if (source !== 'github') throw new Error('Only GitHub projects can provide display settings.');
    const display = checkDisplay(entry.display);
    if (display) result.display = display;
  }
  return result;
}

// Repository IDs survive renames. Manual proposals initially have only a URL.
export function identityKeys(entry) {
  if (entry.source === 'github') {
    const keys = [entry.url.toLowerCase()];
    if (entry.repositoryId) keys.push(`github:${entry.repositoryId}`);
    return keys;
  }
  const url = new URL(entry.url);
  url.pathname = url.pathname.replace(/\/+$/, '');
  return [url.href];
}

function urlHash(entry) {
  return hash('sha256', identityKeys(entry)[0]);
}

export function removalRecord(entry, request) {
  const record = {issue: entry.issue, request, urlHash: urlHash(entry)};
  if (entry.repositoryId) record.repositoryId = entry.repositoryId;
  return record;
}

export function removedProject(removed, entry) {
  if (!removed.length) return;
  // A GitHub URL can be reused by another project. Prefer the ID once resolved.
  if (entry.repositoryId) return removed.find(item => item.repositoryId === entry.repositoryId);
  const key = urlHash(entry);
  return removed.find(item => item.urlHash === key);
}

export function checkIndex(index) {
  if (index?.version !== 1 || index.transportVersion !== transportVersion ||
      !Array.isArray(index.entries) || !Number.isFinite(Date.parse(index.updatedAt))) {
    throw new Error('Invalid index.json');
  }
  checkTypes(index.types);
  const keys = new Set();
  const issues = new Set();
  const removed = index.removed === undefined ? [] : index.removed;
  if (!Array.isArray(removed)) throw new Error('Invalid removed projects');
  const removedKeys = new Set();
  for (const item of removed) {
    if (!Number.isSafeInteger(item?.issue) || item.issue < 1 || issues.has(item.issue) ||
        !Number.isSafeInteger(item.request) || item.request < 1 || issues.has(item.request) ||
        item.issue === item.request || typeof item.urlHash !== 'string' || !/^[a-f0-9]{64}$/.test(item.urlHash) ||
        (item.repositoryId !== undefined && (!Number.isSafeInteger(item.repositoryId) || item.repositoryId < 1)) ||
        Object.keys(item).some(key => !['issue', 'request', 'urlHash', 'repositoryId'].includes(key))) {
      throw new Error('Invalid removal record');
    }
    const key = item.repositoryId ?? item.urlHash;
    if (removedKeys.has(key)) throw new Error('Duplicate removal record');
    removedKeys.add(key);
    issues.add(item.issue);
    issues.add(item.request);
  }
  for (const published of index.entries) {
    const entry = approvedEntry(published);
    checkEntry(entry, index.types);
    if (!Number.isSafeInteger(entry.issue) || entry.issue < 1 || issues.has(entry.issue) ||
        !Number.isSafeInteger(entry.revision) || entry.revision < 1) {
      throw new Error('Invalid entry identifier or revision');
    }
    issues.add(entry.issue);
    if (entry.source === 'github') {
      const state = entry.tracking;
      const upstream = state?.source;
      if (!entry.repositoryId || !Number.isSafeInteger(state?.ownerId) || state.ownerId < 1 ||
          !upstream || typeof upstream.author !== 'string' || typeof upstream.name !== 'string') {
        throw new Error('Invalid repository tracking data');
      }
      const repo = githubSource(upstream.author + '/' + upstream.name);
      const source = checkEntry({...upstream, ...repo, source: 'github'}, index.types);
      if (repo.url.toLowerCase() !== entry.url.toLowerCase() ||
          !isDeepStrictEqual(state, trackingFor(state.ownerId, source, entry))) {
        throw new Error('Repository source or patch does not match the published listing');
      }
    }
    if (removedKeys.size && removedKeys.has(entry.repositoryId ?? urlHash(entry))) {
      throw new Error('Project is still marked as removed');
    }
    for (const key of identityKeys(entry)) {
      if (keys.has(key)) throw new Error(`Duplicate project: ${key}`);
      keys.add(key);
    }
  }
}
