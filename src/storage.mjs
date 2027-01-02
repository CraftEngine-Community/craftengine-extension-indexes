import {transportVersion} from './transport.mjs';

function object(value) {
  return value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function checkHeader(index) {
  if (!object(index) || index.version !== 1 || index.transportVersion !== transportVersion ||
      typeof index.updatedAt !== 'string' || !Number.isFinite(Date.parse(index.updatedAt)) ||
      !object(index.types) || (Object.hasOwn(index, 'removed') && !Array.isArray(index.removed))) {
    throw new Error('Invalid directory manifest in index.json');
  }
}

function register(issues, issue) {
  if (!positive(issue) || issues.has(issue)) throw new Error('Invalid or duplicate issue in the directory');
  issues.add(issue);
  return issue;
}

function recordPath(folder, issue) {
  // The end of the final range can exceed Number.MAX_SAFE_INTEGER.
  const start = BigInt(issue) / 100n * 100n;
  return `${folder}/${start}-${start + 99n}/${issue}.json`;
}

export function isRecordPath(path) {
  const match = typeof path === 'string' && /^(entries|removed)\/\d+-\d+\/([1-9]\d*)\.json$/.exec(path);
  if (!match) return false;
  const issue = Number(match[2]);
  return positive(issue) && path === recordPath(match[1], issue);
}

function projectLabel({name, author}) {
  if (typeof name !== 'string' || !name.trim() || (author !== undefined && typeof author !== 'string')) {
    throw new Error('Invalid project name or author');
  }
  return author?.trim() ? `${name} · ${author}` : name;
}

function json(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

export function splitIndex(index) {
  checkHeader(index);
  if (!Array.isArray(index.entries) || Object.hasOwn(index, 'projects')) throw new Error('Expected a complete index');
  const {entries, removed, ...manifest} = index;
  const records = [];
  const issues = new Set();
  manifest.projects = {};
  for (const entry of entries) {
    if (!object(entry) || !positive(entry.revision)) throw new Error('Invalid project or revision');
    const issue = register(issues, entry.issue);
    manifest.projects[`${issue}@${entry.revision}`] = projectLabel(entry);
    records.push([recordPath('entries', issue), json(entry)]);
  }
  if (removed) {
    manifest.removed = [];
    for (const removal of removed) {
      if (!object(removal)) throw new Error('Invalid removal record');
      const issue = register(issues, removal.issue);
      register(issues, removal.request);
      manifest.removed.push(issue);
      records.push([recordPath('removed', issue), json(removal)]);
    }
  }
  return new Map([['index.json', json(manifest)], ...records]);
}

export async function joinIndex(manifest, readMany) {
  checkHeader(manifest);
  if (!object(manifest.projects) || Object.hasOwn(manifest, 'entries')) throw new Error('Expected projects in index.json');
  const {projects, removed, ...index} = manifest;
  const issues = new Set();
  const entries = Object.entries(projects).map(([key, label]) => {
    const match = /^([1-9]\d*)@([1-9]\d*)$/.exec(key);
    if (!match || !positive(Number(match[2])) || typeof label !== 'string' || !label.trim()) {
      throw new Error('Invalid project reference in index.json');
    }
    const issue = register(issues, Number(match[1]));
    return {path: recordPath('entries', issue), issue, revision: Number(match[2]), label};
  });
  const removals = Array.from(removed ?? [], issue => ({
    path: recordPath('removed', register(issues, issue)), issue,
  }));

  // Validate the entire manifest before asking the caller for any file.
  const paths = [...entries, ...removals].map(row => row.path);
  const files = paths.length ? await readMany(paths) : new Map();
  if (!(files instanceof Map) || files.size !== paths.length) throw new Error('Incomplete directory records');
  function read({path, issue}) {
    const contents = files.get(path);
    if (typeof contents !== 'string') throw new Error(`Missing directory record at ${path}`);
    let row;
    try {
      row = JSON.parse(contents);
    } catch {
      throw new Error(`Invalid JSON in ${path}`);
    }
    if (!object(row) || row.issue !== issue) throw new Error(`Issue mismatch in ${path}`);
    return row;
  }

  index.entries = entries.map(reference => {
    const entry = read(reference);
    if (entry.revision !== reference.revision || projectLabel(entry) !== reference.label) {
      throw new Error(`Project mismatch in ${reference.path}`);
    }
    return entry;
  });
  if (removed) {
    index.removed = removals.map(reference => {
      const removal = read(reference);
      register(issues, removal.request);
      return removal;
    });
  }
  return index;
}
