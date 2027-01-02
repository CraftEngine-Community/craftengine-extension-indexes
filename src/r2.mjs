import {hash} from 'node:crypto';
import {publicBase} from './r2-config.mjs';

const MiB = 1024 * 1024;
export const digest = bytes => hash('sha256', bytes);

function objectUrl(base, key) {
  if (typeof key !== 'string' || !key.split('/').every(part => /^[a-z0-9][a-z0-9.-]*$/.test(part))) {
    throw new Error('Invalid R2 object key');
  }
  return `${base}/${key}`;
}

async function readBody(response, key, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error(`R2 object exceeds the size limit at ${key}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function contentType(key) {
  if (key.endsWith('.json')) return 'application/json; charset=utf-8';
  if (key.endsWith('.avif')) return 'image/avif';
  if (key.endsWith('.webp')) return 'image/webp';
  return 'application/octet-stream';
}

function etag(response, key) {
  const tag = response.headers.get('etag');
  if (!tag) throw new Error(`Missing R2 ETag at ${key}.`);
  if (tag.startsWith('W/')) throw new Error(`Weak R2 ETag at ${key}. Expected a strong ETag for conditional writes.`);
  if (!/^"[^"\s]+"$/.test(tag)) throw new Error(`Invalid R2 ETag at ${key}.`);
  return tag;
}

// Only the S3 endpoint receives signed requests. Public reads never carry credentials.
export async function openBucket(env, {readOnly = false, verifyCors = false, send = fetch} = {}) {
  let base, client;
  if (readOnly) {
    base = publicBase(env);
  } else {
    const {R2_ACCOUNT_ID: account, R2_ACCESS_KEY_ID: accessKeyId,
      R2_SECRET_ACCESS_KEY: secretAccessKey} = env;
    const bucket = env.R2_BUCKET || 'craftengine-extension-indexes';
    if (!/^[a-f0-9]{32}$/.test(account ?? '') || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket ?? '')) {
      throw new Error('Check the R2_ACCOUNT_ID repository secret and R2 bucket name.');
    }
    if (!accessKeyId?.trim() || !secretAccessKey?.trim()) {
      throw new Error('Set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY in Actions secrets.');
    }
    base = `https://${account}.r2.cloudflarestorage.com/${bucket}`;
    const {AwsClient} = await import('aws4fetch');
    client = new AwsClient({accessKeyId, secretAccessKey, service: 's3', region: 'auto'});
  }

  async function request(key, method, body, headers) {
    const url = objectUrl(base, key);
    if (readOnly && verifyCors) headers = {Origin: 'https://momirealms.net'};
    const init = {method, headers, body, redirect: 'error', signal: AbortSignal.timeout(30_000)};
    let response;
    try {
      const req = client ? await client.sign(url, init) : new Request(url, {...init, cache: 'no-store'});
      // Compression can weaken the ETag needed for If-Match. Keep encoding negotiation outside the signature.
      if (client && method === 'GET') req.headers.set('Accept-Encoding', 'identity');
      response = await send(req);
    } catch {
      // A network error can include signed request headers.
      throw new Error(`R2 ${method} ${key} failed before receiving a response.`);
    }
    if (response.status === 200) {
      if (readOnly && verifyCors && response.headers.get('access-control-allow-origin') !== '*') {
        await response.body?.cancel();
        throw new Error(`Public CORS check failed at ${key}. Apply cors.json and refresh cached responses.`);
      }
      return response;
    }
    if (client && method === 'GET' && response.status === 404) {
      // A missing bucket or a broken public endpoint must never initialize an empty directory.
      if (/<Code>NoSuchKey<\/Code>/.test((await readBody(response, key, 16 * 1024)).toString())) return null;
    } else {
      await response.body?.cancel();
    }
    if (response.status === 412 || response.status === 409) {
      throw new Error(`Concurrent R2 update at ${key}. Reload the index and retry.`);
    }
    if (readOnly) {
      const ray = response.headers.get('cf-ray');
      const details = [];
      if (/^[a-f0-9]{12,32}(-[a-z]{3})?$/i.test(ray ?? '')) details.push(`CF-Ray ${ray}`);
      if (response.headers.get('cf-mitigated') === 'challenge') details.push('Cloudflare challenge');
      const info = [`HTTP ${response.status}`, ...details].join(', ');
      throw new Error(`Public GET ${url} failed (${info}).`);
    }
    throw new Error(`R2 ${method} ${key} failed (HTTP ${response.status}).`);
  }

  return {
    async get(key, limit = 16 * MiB) {
      const response = await request(key, 'GET');
      if (!response) return null;
      return {bytes: await readBody(response, key, limit), etag: client ? etag(response, key) : null};
    },

    async put(key, bytes, {match, immutable = false} = {}) {
      if (!client) throw new Error('Public R2 access is read-only.');
      const headers = {
        'Content-Type': contentType(key),
        'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-store',
        'X-Amz-Content-Sha256': digest(bytes),
      };
      if (match === null) headers['If-None-Match'] = '*';
      else if (match !== undefined) headers['If-Match'] = match;
      const response = await request(key, 'PUT', bytes, headers);
      await response.body?.cancel();
      return etag(response, key);
    },
  };
}
