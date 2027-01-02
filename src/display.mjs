import {createHash} from 'node:crypto';
import {encodeAvif, legacyPath, sourceId, validImageDimensions} from './previews.mjs';
import {listingText, textLimits} from './text.mjs';

const MiB = 1024 * 1024;
const limits = {
  icon: {source: 5 * MiB, published: MiB, pixels: 1024 * 1024, recommended: '256 × 256'},
  background: {source: 10 * MiB, published: 2 * MiB, pixels: 2800 * 800, recommended: '2100 × 600'},
};
export const localizedFields = Object.keys(textLimits);
const fields = [...localizedFields, 'accent', 'icon', 'background', 'discord', 'qq'];
const locales = ['en', 'zh-Hans'];
const imageRules = {
  icon: 'Use a square PNG, JPEG or WebP with sides of 128–1024 px.',
  background: 'Use a PNG, JPEG or WebP 700–2800 px wide and 200–800 px high with an aspect ratio from 3:1 to 4:1.',
};

// Only validated file errors may become warnings. Network and API failures must propagate.
export class DisplayFileError extends Error {}
class PublishedSizeError extends DisplayFileError {}

function checkKeys(value, allowed, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) {
    throw new Error(`Invalid ${field} object`);
  }
}

function localized(value, field) {
  checkKeys(value, locales, field);
  const result = {};
  for (const locale of locales) {
    if (!Object.hasOwn(value, locale)) continue;
    result[locale] = listingText(value[locale], field);
  }
  if (!Object.keys(result).length) throw new Error(`Missing display ${field} translation`);
  return result;
}

function normalizeText(value) {
  const result = {};
  for (const field of localizedFields) {
    if (Object.hasOwn(value, field)) result[field] = localized(value[field], field);
  }
  return result;
}

export function checkTranslations(value) {
  if (value === undefined) return;
  checkKeys(value, localizedFields, 'translations');
  const result = normalizeText(value);
  return Object.keys(result).length ? result : undefined;
}

function isQQInvite(value) {
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  const [address] = value.split(/[?#]/, 1);
  return /^https:\/\/(?:qm\.qq\.com\/(?:q\/[\w-]+|cgi-bin\/qm\/qr)|jq\.qq\.com|qun\.qq\.com\/universal-share\/share)\/?$/i.test(address);
}

export function checkCommunity(input) {
  const result = {};
  for (const field of ['discord', 'qq']) {
    let value = input[field];
    if (field === 'qq' && Number.isSafeInteger(value)) value = String(value);
    if (value === undefined || (typeof value === 'string' && !value.trim())) continue;
    if (typeof value !== 'string') throw new Error(`Invalid ${field} invite`);
    value = value.trim();
    if (field === 'discord') {
      if (!/^https:\/\/(?:discord\.gg\/|discord\.com\/invite\/)[\w-]{1,64}\/?$/.test(value)) {
        throw new Error('Invalid Discord invite');
      }
      value = value.replace(/\/$/, '');
    } else if (!/^[1-9]\d{4,11}$/.test(value) && !isQQInvite(value)) {
      throw new Error('Invalid QQ group number or invite');
    }
    result[field] = value;
  }
  return result;
}

function imageSource(path) {
  return typeof path === 'string' && /\.(?:png|jpe?g|webp)$/i.test(path) &&
    path.split('/').every(part => /^[a-zA-Z0-9._-]+$/.test(part) && part !== '.' && part !== '..');
}

export function checkDisplay(value) {
  if (value === undefined) return;
  checkKeys(value, fields, 'display');
  const result = normalizeText(value);
  if (Object.hasOwn(value, 'accent')) {
    if (typeof value.accent !== 'string' || !/^#[a-f0-9]{6}$/i.test(value.accent)) {
      throw new Error('Invalid accent (expected #RRGGBB)');
    }
    result.accent = value.accent.toLowerCase();
  }
  for (const field of Object.keys(limits)) {
    if (!Object.hasOwn(value, field)) continue;
    const path = value[field];
    if (typeof path !== 'string' || !(sourceId.test(path) || legacyPath.test(path))) {
      throw new Error(`Invalid display ${field} path`);
    }
    result[field] = path;
  }
  Object.assign(result, checkCommunity(value));
  return Object.keys(result).length ? result : undefined;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function warnUnknown(value, allowed, warnings, prefix = '') {
  const extra = Object.keys(value).filter(key => !allowed.includes(key));
  if (!extra.length) return;
  const names = extra.slice(0, 4).map(key => /^[a-zA-Z0-9_-]{1,40}$/.test(key) ? '`' + key + '`' : '(invalid key)');
  warnings[prefix + 'unknown'] = `Unsupported keys (${names.join(', ')}${extra.length > 4 ? ', …' : ''}). Use ${allowed.join(', ')}.`;
}

function filterText(value, warnings, prefix) {
  const result = {};
  for (const field of localizedFields) {
    if (!Object.hasOwn(value, field)) continue;
    const path = prefix + field;
    const input = value[field];
    const single = !prefix && typeof input === 'string';
    const translations = single ? {en: input} : input;
    if (!isObject(translations) || !Object.keys(translations).length) {
      warnings[path] = 'Expected an object with text in en, zh-Hans or both.';
      continue;
    }
    warnUnknown(translations, locales, warnings, path + '.');
    for (const locale of locales) {
      if (!Object.hasOwn(translations, locale)) continue;
      const key = single ? path : path + '.' + locale;
      try {
        const valid = listingText(translations[locale], field, warnings, key);
        result[field] = {...result[field], [locale]: valid};
      } catch (error) {
        warnings[key] = error.message;
      }
    }
  }
  return result;
}

export function filterTranslations(value, warnings) {
  if (value === undefined || (typeof value === 'string' && !value.trim())) return;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      warnings.translations = 'Invalid JSON. Provide a JSON object with localized text.';
      return;
    }
  }
  if (!isObject(value)) {
    warnings.translations = 'Expected a JSON object with localized text.';
    return;
  }
  warnUnknown(value, localizedFields, warnings, 'translations.');
  const result = filterText(value, warnings, 'translations.');
  return Object.keys(result).length ? result : undefined;
}

export function filterCommunity(value, warnings) {
  const result = {};
  for (const field of ['discord', 'qq']) {
    if (!Object.hasOwn(value, field)) continue;
    try {
      Object.assign(result, checkCommunity({[field]: value[field]}));
    } catch {
      warnings[field] = field === 'discord'
        ? 'Use an HTTPS invite from discord.gg or discord.com/invite.'
        : 'Use a 5–12 digit group number or an HTTPS group invite from qm.qq.com, jq.qq.com or qun.qq.com.';
    }
  }
  return result;
}

// Missing fields normally mean deletion. A failed validation must not erase the approved value.
export function retainFiltered(value, previous, warnings, prefix = '') {
  if (!previous || !warnings) return value;
  if (warnings.manifest) return previous;
  const result = {...value};
  const paths = Object.keys(warnings).filter(path => typeof warnings[path] === 'string');
  for (const [field, old] of Object.entries(previous)) {
    const path = prefix + field;
    if ((paths.includes(path) && field !== 'types') || (warnings[prefix + 'unknown'] && !Object.hasOwn(result, field))) {
      result[field] = old;
    } else if (paths.some(key => key.startsWith(path + '.'))) {
      result[field] = result[field] ? retainFiltered(result[field], old, warnings, path + '.') : old;
    }
  }
  return Object.keys(result).length ? result : undefined;
}

function jpegInfo(bytes) {
  // Skip complete metadata segments, including embedded thumbnails, until the frame header.
  let frame;
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset] !== 0xff) return;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length || marker === 0xd9) return;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length - 2) return;
    if (marker === 0xda) return frame;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (size < 11 || size !== 8 + 3 * bytes[offset + 7] || frame) return;
      frame = {format: 'jpg', width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3)};
    }
    offset += size;
  }
}

function webpInfo(bytes) {
  let canvas;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const type = bytes.toString('latin1', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (offset + 8 + size > bytes.length) return;
    const data = bytes.subarray(offset + 8, offset + 8 + size);
    if (type === 'VP8X' && offset === 12 && size === 10) {
      canvas = {format: 'webp', width: 1 + data.readUIntLE(4, 3), height: 1 + data.readUIntLE(7, 3)};
    } else if (type === 'ANMF' && canvas && size > 16) {
      return canvas;
    } else if (type === 'VP8 ' || type === 'VP8L') {
      let width, height;
      if (type === 'VP8 ') {
        if (size < 10 || (data[0] & 1) || data.toString('hex', 3, 6) !== '9d012a') return;
        width = data.readUInt16LE(6) & 0x3fff;
        height = data.readUInt16LE(8) & 0x3fff;
      } else {
        if (size < 5 || data[0] !== 0x2f || (data[4] & 0xe0)) return;
        const bits = data.readUInt32LE(1);
        width = 1 + (bits & 0x3fff);
        height = 1 + ((bits >>> 14) & 0x3fff);
      }
      if (canvas && (canvas.width !== width || canvas.height !== height)) return;
      return {format: 'webp', width, height};
    } else if (!canvas) return;
    offset += 8 + size + (size % 2);
  }
}

function imageInfo(bytes) {
  if (bytes.length >= 57 && bytes.toString('hex', 0, 16) === '89504e470d0a1a0a0000000d49484452' &&
      bytes.includes('IDAT') && bytes.subarray(-12).toString('hex') === '0000000049454e44ae426082') {
    return {format: 'png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20)};
  }
  if (bytes.length >= 20 && bytes.toString('hex', 0, 3) === 'ffd8ff' &&
      bytes.readUInt16BE(bytes.length - 2) === 0xffd9) return jpegInfo(bytes);
  if (bytes.length >= 20 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.readUInt32LE(4) === bytes.length - 8 &&
      bytes.toString('latin1', 8, 12) === 'WEBP') return webpInfo(bytes);
}

function checkPublishedSize(field, bytes) {
  const limit = limits[field];
  if (bytes.length > limit.published) {
    throw new PublishedSizeError(
      `The encoded ${field} is ${Math.ceil(bytes.length / 1024)} KiB, above the ${limit.published / MiB} MiB publishing limit. ` +
      `Try exporting a copy at ${limit.recommended} px.`
    );
  }
}

function validateImage(field, bytes, source) {
  if (!Object.hasOwn(limits, field) || !Buffer.isBuffer(bytes)) {
    throw new DisplayFileError('Invalid display image size.');
  }
  if (source && bytes.length > limits[field].source) throw new DisplayFileError(`The original ${field} is too large.`);
  if (!source) checkPublishedSize(field, bytes);
  const {format, width, height} = imageInfo(bytes) ?? {};
  if (!width || !height) throw new DisplayFileError(`Invalid or unsupported ${field} image.`);
  if (source && source.split('.').at(-1).toLowerCase().replace(/^jpeg$/, 'jpg') !== format) {
    throw new DisplayFileError(`The ${width} × ${height} px ${field} does not match its file extension.`);
  }
  if (!validImageDimensions(field, width, height)) {
    throw new DisplayFileError(`The image measures ${width} × ${height} px.`);
  }
  return format;
}

export function imagePath(field, bytes) {
  if (validateImage(field, bytes) !== 'webp') throw new DisplayFileError('Expected a WebP image for publication.');
  return `media/${createHash('sha256').update(bytes).digest('hex')}.webp`;
}

// Only pre-migration listings lack an original digest. Reproduce their old
// fingerprint once to guard against publishing an unreviewed source change.
async function legacyWebP(field, bytes, format) {
  const {default: sharp} = await import('sharp');
  try {
    const image = sharp(bytes, {limitInputPixels: limits[field].pixels, autoOrient: true, pages: 1});
    const animated = format === 'webp' && bytes.toString('latin1', 12, 16) === 'VP8X' && (bytes[20] & 2);
    if (format === 'webp' && !animated && bytes.length <= limits[field].published) {
      // Preserve an existing WebP without another lossy generation.
      await image.stats();
      return bytes;
    }
    if (field === 'icon') return await image.webp({lossless: true}).toBuffer();

    const compressed = await image.clone().webp({quality: 90, smartSubsample: true}).toBuffer();
    if (format !== 'png') return compressed;
    // Pixel art can be smaller in lossless mode than in photographic mode.
    const lossless = await image.webp({lossless: true}).toBuffer();
    return lossless.length <= compressed.length ? lossless : compressed;
  } catch {
    throw new DisplayFileError(`Could not decode or encode the ${field}. Check the source image.`);
  }
}

export async function readDisplay(bytes, readFile, {previous, migration} = {}) {
  const media = new Map();
  const warnings = {};
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
  } catch {
    warnings.manifest = 'Expected valid UTF-8 JSON in craftengine-extension.json.';
  }
  if (!isObject(value)) {
    warnings.manifest ??= 'Expected a JSON object in craftengine-extension.json.';
    return {display: undefined, media, warnings};
  }
  warnUnknown(value, fields, warnings);
  const display = {...filterText(value, warnings, ''), ...filterCommunity(value, warnings)};
  if (Object.hasOwn(value, 'accent')) {
    try {
      display.accent = checkDisplay({accent: value.accent}).accent;
    } catch {
      warnings.accent = 'Expected a six-digit hexadecimal color such as #6587ef.';
    }
  }
  for (const [field, limit] of Object.entries(limits)) {
    if (!Object.hasOwn(value, field)) continue;
    const prior = previous?.[field];
    if (migration && !legacyPath.test(prior)) continue;
    const source = value[field];
    try {
      if (!imageSource(source)) {
        throw new DisplayFileError(
          `Invalid ${field} file path or extension. Use a repository-relative path like assets/${field}.png on the source repository's default branch. URLs are not supported.`
        );
      }
      const original = await readFile(source, limit.source);
      const format = validateImage(field, original, source);
      const id = 'sha256:' + createHash('sha256').update(original).digest('hex');
      if (prior === id) {
        display[field] = id;
        continue;
      }
      let oldSize;
      if (legacyPath.test(prior)) {
        const legacy = await legacyWebP(field, original, format);
        const matched = legacy.length <= limit.published && imagePath(field, legacy) === prior;
        if (migration && !matched) continue;
        if (!migration && matched) {
          display[field] = prior;
          continue;
        }
        oldSize = legacy.length;
      }
      let image;
      try {
        image = await encodeAvif(field, original);
      } catch {
        throw new DisplayFileError(`Could not decode or encode the ${field}. Check the source image.`);
      }
      checkPublishedSize(field, image);
      display[field] = id;
      media.set(id, image);
      if (migration) migration.set(field, oldSize);
    } catch (error) {
      if (!(error instanceof DisplayFileError) && error.status !== 404) throw error;
      const reason = error.status === 404 ? `The ${field} file was not found on the source repository's default branch.` : error.message;
      warnings[field] = error instanceof PublishedSizeError ? reason :
        `${reason} ${imageRules[field]} The original file can be up to ${limit.source / MiB} MiB. Aim for ${limit.recommended} px.`;
    }
  }
  return {display: Object.keys(display).length ? display : undefined, media, warnings};
}
