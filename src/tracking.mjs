import {hash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {checkEntry, repositoryEntry} from './catalog.mjs';
import {checkDisplay, localizedFields, retainFiltered} from './display.mjs';
import {trackingFor, withSource} from './patch.mjs';

const keysOf = (a, b) => new Set([...Object.keys(a), ...Object.keys(b)]);

function flatten(display) {
  const fields = {};
  for (const [field, value] of Object.entries(display ?? {})) {
    if (localizedFields.includes(field)) {
      for (const [locale, text] of Object.entries(value)) fields[field + '.' + locale] = text;
    } else fields[field] = value;
  }
  return fields;
}

function group(fields) {
  if (!Object.keys(fields).length) return;
  const display = {};
  for (const [key, value] of Object.entries(fields)) {
    const [field, locale] = key.split('.');
    if (locale) (display[field] ??= {})[locale] = value;
    else display[field] = value;
  }
  return display;
}

export function observe(repo, types, previous) {
  const warnings = {};
  const entry = repositoryEntry(repo, types, warnings);
  if (previous?.repositoryId === repo.id && typeof warnings.githubDescription === 'string') {
    entry.description = previous.tracking.source.description;
  }
  const tracking = trackingFor(repo.owner.id, entry, entry);
  return {entry, tracking, ...(Object.keys(warnings).length && {warnings})};
}

export function observeDisplay(observed, previous, warnings) {
  const display = checkDisplay(retainFiltered(observed.entry.display, previous?.tracking.source.display, warnings));
  if (display) observed.entry.display = display;
  else delete observed.entry.display;
  observed.tracking = trackingFor(observed.tracking.ownerId, observed.entry, observed.entry);
}

// The Wiki gives form translations and community contacts precedence over the manifest.
function manualFields(entry) {
  const fields = flatten(entry.translations);
  for (const key of ['discord', 'qq']) if (entry[key]) fields[key] = entry[key];
  return fields;
}

function setOptional(entry, field, value) {
  if (value === undefined) delete entry[field];
  else entry[field] = value;
}

function setManualFields(entry, fields) {
  const {discord, qq, ...translations} = fields;
  setOptional(entry, 'discord', discord);
  setOptional(entry, 'qq', qq);
  setOptional(entry, 'translations', group(translations));
}

function reconcileDisplay(current, incoming) {
  const baseline = flatten(current.tracking.source.display);
  const source = flatten(incoming);
  const visible = flatten(current.display);
  const manual = manualFields(current);
  const proposed = {...visible};
  const proposedManual = {...manual};
  let pending = false;
  for (const key of keysOf(baseline, source)) {
    if (source[key] === baseline[key]) continue;
    const approved = manual[key] ?? visible[key];
    const removed = source[key] === undefined && manual[key] === undefined && approved === baseline[key];
    setOptional(proposed, key, source[key]);
    delete proposedManual[key];
    if (removed || approved === source[key]) {
      setOptional(visible, key, source[key]);
      setOptional(baseline, key, source[key]);
      delete manual[key];
    } else {
      pending = true;
    }
  }
  return {visible: group(visible), proposed: group(proposed), baseline: group(baseline), manual, proposedManual, pending};
}

const sameTypes = (left, right) => left.length === right.length && left.every(key => right.includes(key));

function topicConflict(current, incoming) {
  const previous = current.tracking.source.types;
  if (sameTypes(previous, incoming)) return false;
  return current.types.some(key => !previous.includes(key) && !incoming.includes(key)) ||
    previous.some(key => !current.types.includes(key) && incoming.includes(key));
}

export function changesFor(current, observation, types, displayVerified = true) {
  const {entry, tracking} = observation;
  if (current.repositoryId !== entry.repositoryId) throw new Error('GitHub repository ID changed');
  const old = current.tracking.source;
  const baseline = {...old};
  const updated = {...current};
  const conflictingTypes = topicConflict(current, entry.types);
  if (!conflictingTypes && !sameTypes(old.types, entry.types)) {
    updated.types = baseline.types = entry.types;
  }

  if (entry.description === current.description || (!entry.description && current.description === old.description)) {
    updated.description = baseline.description = entry.description;
  }
  const display = displayVerified && reconcileDisplay(current, entry.display);
  if (display) {
    setOptional(updated, 'display', display.visible);
    setManualFields(updated, display.manual);
    setOptional(baseline, 'display', display.baseline);
  }

  const visibleChange = updated.description !== current.description || !sameTypes(updated.types, current.types) ||
    !isDeepStrictEqual(updated.display, current.display) || !isDeepStrictEqual(manualFields(updated), manualFields(current));
  if (visibleChange) updated.revision++;
  const listed = visibleChange || !isDeepStrictEqual(baseline, old)
    ? withSource(updated, current.tracking.ownerId, baseline) : current;
  if (!displayVerified) return {listed};

  const ownerChanged = current.tracking.ownerId !== tracking.ownerId || old.author !== entry.author;
  const moved = ownerChanged || old.name !== entry.name;
  const descriptionChanged = baseline.description !== entry.description;
  if (!moved && !descriptionChanged && !display.pending && !conflictingTypes) return {listed};

  const suggested = {
    ...listed,
    display: display.proposed,
    ...(conflictingTypes && {types: entry.types}),
    ...(moved && {url: entry.url}),
    ...(old.author !== entry.author && {author: entry.author}),
    ...(old.name !== entry.name && {name: entry.name}),
    ...(descriptionChanged && {description: entry.description}),
  };
  setManualFields(suggested, display.proposedManual);
  return {listed, proposal: checkEntry(suggested, types)};
}

export function approvedPath(current, path) {
  if (!path.startsWith('display.')) return path;
  const key = path.slice('display.'.length);
  const [field, locale] = key.split('.');
  if (locale && current.translations?.[field]?.[locale]) return 'translations.' + key;
  if ((key === 'discord' || key === 'qq') && current[key]) return key;
  if (locale && !current.display?.[field]?.[locale] && current[field] !== current.tracking.source[field]) return field;
  return path;
}

// Conflict paths are derived from verified data, never from the editable issue text.
export function reviewConflicts(current, proposal) {
  const conflicts = [];
  const source = current.tracking.source;
  if (!sameTypes(proposal.types, current.types)) conflicts.push('types');
  for (const field of localizedFields) {
    if (proposal[field] !== current[field] && current[field] !== source[field]) conflicts.push(field);
  }
  const baseline = flatten(source.display);
  const approved = {...flatten(current.display), ...manualFields(current)};
  const incoming = {...flatten(proposal.display), ...manualFields(proposal)};
  for (const key of keysOf(incoming, approved)) {
    if (approved[key] === incoming[key]) continue;
    const path = 'display.' + key;
    if (baseline[key] !== approved[key] || approvedPath(current, path) !== path) conflicts.push(path);
  }
  return conflicts;
}

export function keepReviewedFields(proposal, current, conflicts) {
  if (!conflicts.length) return proposal;
  const draft = {...proposal};
  const visible = flatten(current.display);
  const fields = flatten(proposal.display);
  const manual = manualFields(current);
  const proposedManual = manualFields(proposal);
  for (const path of conflicts) {
    if (!path.startsWith('display.')) {
      draft[path] = current[path];
      continue;
    }
    const key = path.slice('display.'.length);
    setOptional(fields, key, visible[key]);
    setOptional(proposedManual, key, manual[key]);
  }
  setOptional(draft, 'display', group(fields));
  setManualFields(draft, proposedManual);
  return draft;
}

// A manual edit can settle the fields it reviewed without accepting unrelated repository updates.
export function confirmSource(confirmed, candidate, current, observed, refresh) {
  const {entry, tracking} = observed;
  if (refresh || current?.repositoryId !== entry.repositoryId) return withSource(confirmed, tracking.ownerId, entry);
  const source = {...current.tracking.source};
  let ownerId = current.tracking.ownerId;
  if (current.url !== confirmed.url) {
    ownerId = tracking.ownerId;
    source.author = entry.author;
    source.name = entry.name;
  }
  if (confirmed.description === entry.description || candidate.description === entry.description) {
    source.description = entry.description;
  }
  if (sameTypes(confirmed.types, entry.types) || sameTypes(candidate.types, entry.types)) source.types = entry.types;
  return withSource(confirmed, ownerId, source);
}

export function changeKey(current, {entry, tracking}) {
  // Local edits and automatic type updates must not reopen a rejected source revision.
  const key = [current.issue, entry.repositoryId, tracking.ownerId, entry.author + '/' + entry.name, hash('sha256', entry.description)];
  if (topicConflict(current, entry.types)) key.push({topics: [...entry.types].sort()});
  if (entry.display) key.push(entry.display);
  return hash('sha256', JSON.stringify(key));
}
