import {deflateSync} from 'node:zlib';

export const transportPath = 'index.bjson';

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

export function encodeTransport({version, updatedAt, types, entries}) {
  const labels = Object.entries(types).map(([id, names]) => [id, names.en, names['zh-Hans']]);
  const ids = new Map(labels.map(([id], position) => [id, position]));

  // Validated text excludes control characters, so the unit separator needs no escaping.
  function column(read) {
    const values = entries.map(entry => read(entry) ?? '');
    if (values.some(value => typeof value !== 'string' || /[\x00\x1f]/.test(value))) {
      throw new Error('Invalid text in the extension directory');
    }
    return values.some(Boolean) ? values.join('\x1f') : '';
  }
  function columns(fields, source) {
    return fields.map(field => column(entry => {
      const value = (source ? entry[source] : entry)?.[field];
      return field === 'qq' && Number.isSafeInteger(value) ? String(value) : value;
    }));
  }
  function translations(source) {
    return ['name', 'author', 'description'].flatMap(field =>
      ['en', 'zh-Hans'].map(locale => column(entry => entry[source]?.[field]?.[locale])));
  }
  const directory = [
    version, Date.parse(updatedAt), labels,
    entries.map(entry => entry.issue),
    entries.map(entry => entry.revision),
    entries.map(entry => entry.types.map(type => ids.get(type))),
    columns(['source', 'url', 'name', 'author', 'description', 'discord', 'qq']),
    columns(['icon', 'background', 'accent', 'discord', 'qq'], 'display'),
    translations('display'), translations('translations'),
  ];
  return deflateSync(encode(directory), {level: 9});
}
