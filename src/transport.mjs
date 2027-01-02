import {hash} from 'node:crypto';
import {deflateSync} from 'node:zlib';

export const transportPath = 'index.bjson';
export const transportVersion = 2;
const inlineCount = 10;
const chunkSize = 100;

// BJSON 0.4 uses little-endian numbers and byte lengths for strings and arrays.
function sized(tag, value) {
  const width = value <= 0xff ? 1 : value <= 0xffff ? 2 : value <= 0xffffffff ? 4 : 8;
  const header = Buffer.allocUnsafe(1 + width);
  header[0] = tag + Math.log2(width);
  if (width === 8) header.writeBigUInt64LE(BigInt(value), 1);
  else header.writeUIntLE(value, 1, width);
  return header;
}

function encode(value) {
  if (value === '') return Buffer.from([2]);
  if (Number.isSafeInteger(value) && value >= 0) return sized(4, value);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value);
    return Buffer.concat([sized(16, bytes.length), bytes]);
  }
  if (!Array.isArray(value)) throw new TypeError('Unexpected value in the extension directory');
  const parts = value.map(encode);
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  return Buffer.concat([sized(32, size), ...parts]);
}

function compress(value) {
  return deflateSync(encode(value), {level: 9});
}

// Check individual values before joining columns with the unit separator.
function text(value) {
  if (value == null) return '';
  if (typeof value !== 'string' || !value.isWellFormed() || /\p{Cc}/u.test(value)) {
    throw new Error('Invalid text in the extension directory');
  }
  return value;
}

function qq(value) {
  return Number.isSafeInteger(value) ? String(value) : text(value);
}

function detailRow(entry) {
  const {issue, revision, url, description, discord, display, translations} = entry;
  return [
    issue, revision, text(url), text(description), text(discord), qq(entry.qq),
    text(display?.icon), text(display?.background), text(display?.accent), text(display?.discord), qq(display?.qq),
    text(display?.description?.en), text(display?.description?.['zh-Hans']),
    text(translations?.description?.en), text(translations?.description?.['zh-Hans']),
  ];
}

export function encodeDirectory({version, updatedAt, types, entries}) {
  if (version !== 1) throw new Error('Invalid index.json version');
  const labels = Object.entries(types).map(([id, names]) => [text(id), text(names.en), text(names['zh-Hans'])]);
  const ids = new Map(labels.map(([id], position) => [id, position]));

  function column(read) {
    const values = entries.map(entry => text(read(entry)));
    return values.some(Boolean) ? values.join('\x1f') : '';
  }
  function names(source) {
    return ['name', 'author'].flatMap(field =>
      ['en', 'zh-Hans'].map(locale => column(entry => entry[source]?.[field]?.[locale])));
  }

  const files = [];
  function addChunk(rows) {
    const bytes = compress([transportVersion, rows]);
    const digest = hash('sha256', bytes);
    files.push([`chunks/${digest}.bjson`, bytes]);
    return digest;
  }

  // Keep columns in source order. Fixed issue ranges keep unaffected chunks reusable
  // when a listing is added or removed, even if its position in the directory changes.
  const remaining = entries.toSorted((a, b) => a.issue - b.issue).map(detailRow);
  const inlineRows = remaining.splice(-inlineCount).reverse();
  const groups = Map.groupBy(remaining, ([issue]) => Math.floor(issue / chunkSize));
  const chunks = Array.from(groups.values(), rows => [addChunk(rows), rows.map(([issue]) => issue)]);
  // Search can render every result from the same detail rows. A single chunk already covers them all.
  const searchHash = chunks.length > 1 ? addChunk(remaining) : chunks[0]?.[0] ?? '';
  const directory = [
    transportVersion, Date.parse(updatedAt), labels,
    entries.map(entry => entry.issue),
    entries.map(entry => entry.revision),
    entries.map(entry => entry.types.map(type => ids.get(type))),
    ['source', 'name', 'author'].map(field => column(entry => entry[field])),
    names('display'), names('translations'), inlineRows, chunks, searchHash,
  ];
  return new Map([[transportPath, compress(directory)], ...files]);
}

export function encodeTransport(index) {
  return encodeDirectory(index).get(transportPath);
}
