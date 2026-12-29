import {isDeepStrictEqual} from 'node:util';

const sourceFields = ['name', 'author', 'description', 'types', 'display'];
const listingFields = [...sourceFields, 'translations', 'discord', 'qq'];
const select = (value, keys) => Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// JSON Merge Patch treats null as a deletion and replaces arrays as a unit.
function difference(source, listing) {
  const patch = {};
  for (const key of new Set([...Object.keys(source), ...Object.keys(listing)])) {
    const before = source[key], after = listing[key];
    if (isDeepStrictEqual(before, after)) continue;
    if (after === undefined) patch[key] = null;
    else if (object(after) && object(before)) patch[key] = difference(before, after);
    else patch[key] = after;
  }
  return patch;
}

export function applyPatch(source, patch) {
  const result = {...source};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else if (object(value)) result[key] = applyPatch(source?.[key], value);
    else result[key] = value;
  }
  return result;
}

export function trackingFor(ownerId, repository, entry) {
  const source = select(repository, sourceFields);
  return {ownerId, source, patch: difference(source, select(entry, listingFields))};
}

export function withSource(entry, ownerId, repository) {
  const tracking = trackingFor(ownerId, repository, entry);
  const result = {...entry};
  for (const key of listingFields) delete result[key];
  return {...result, ...applyPatch(tracking.source, tracking.patch), tracking};
}
