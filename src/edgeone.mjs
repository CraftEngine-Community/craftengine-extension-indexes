import {createHash, createHmac} from 'node:crypto';
import {appendFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {publicBase} from './r2-config.mjs';

const repository = 'CraftEngine-Community/craftengine-extension-indexes';
const mirror = 'https://craftengine-extension-indexes.gtemc.cn/index.bjson';
const host = 'teo.tencentcloudapi.com';
const action = 'CreatePurgeTask';
const contentType = 'application/json; charset=utf-8';

// TC3 signs the exact JSON bytes sent to Tencent Cloud, using the UTC request date.
function authorization(id, key, timestamp, body) {
  const hash = value => createHash('sha256').update(value).digest('hex');
  const sign = (secret, value) => createHmac('sha256', secret).update(value).digest();
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const scope = `${date}/teo/tc3_request`;
  const headers = `content-type:${contentType}\nhost:${host}\nx-tc-action:${action.toLowerCase()}\n`;
  const signed = 'content-type;host;x-tc-action';
  const request = ['POST', '/', '', headers, signed, hash(body)].join('\n');
  const toSign = ['TC3-HMAC-SHA256', timestamp, scope, hash(request)].join('\n');
  const signingKey = sign(sign(sign(`TC3${key}`, date), 'teo'), 'tc3_request');
  const signature = sign(signingKey, toSign).toString('hex');
  return `TC3-HMAC-SHA256 Credential=${id}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
}

function sourceUrl(env) {
  const url = `${publicBase(env)}/index.bjson`;
  if (new URL(url).hostname.replace(/\.+$/, '') === new URL(mirror).hostname) {
    throw new Error('R2_PUBLIC_BASE_URL must use a different host from the EdgeOne mirror.');
  }
  return url;
}

export async function purgeIndex(env, send = fetch) {
  sourceUrl(env);
  const {EDGEONE_ZONE_ID: zone, TENCENT_SECRET_ID: id, TENCENT_SECRET_KEY: key} = env;
  if (!/^zone-[a-z0-9]+$/i.test(zone) || !id?.trim() || !key?.trim()) {
    throw new Error('Check EDGEONE_ZONE_ID and the Tencent Cloud credentials in Actions settings.');
  }
  const body = JSON.stringify({ZoneId: zone, Type: 'purge_url', Targets: [mirror]});
  const timestamp = Math.floor(Date.now() / 1000);
  let result, status;
  try {
    const response = await send(`https://${host}/`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000), body,
      headers: {
        'Content-Type': contentType,
        'X-TC-Action': action,
        'X-TC-Version': '2022-09-01',
        'X-TC-Timestamp': String(timestamp),
        Authorization: authorization(id, key, timestamp, body),
      },
    });
    status = response.status;
    result = (await response.json()).Response;
  } catch {
    // A transport error can include the signed request headers.
    throw new Error('Could not complete the EdgeOne purge request.');
  }
  const code = result?.Error?.Code;
  if (result?.FailedList != null && (!Array.isArray(result.FailedList) || result.FailedList.length)) {
    throw new Error('EdgeOne rejected the index URL. Check the zone and its purge quota.');
  }
  if (status !== 200 || result?.Error || !result?.JobId) {
    const reason = typeof code === 'string' && /^[\w.-]{1,100}$/.test(code) ? code : `HTTP ${status}`;
    throw new Error(`EdgeOne did not accept the index purge (${reason}).`);
  }
}

async function indexHash(url, get) {
  try {
    const response = await get(url, {redirect: 'error', signal: AbortSignal.timeout(8000)});
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      return;
    }
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 16 * 1024 * 1024) return;
      hash.update(chunk);
    }
    if (size) return hash.digest('hex');
  } catch {
    // A failed public read provides no evidence of the current index hash.
  }
}

export async function waitForIndex(phase, env, get = fetch, pause = sleep) {
  const origin = phase === 'origin';
  if (!origin && phase !== 'verify') throw new Error('Unknown cache refresh phase.');
  if (origin && env.CONFIGURED !== 'true') {
    throw new Error('EdgeOne refresh skipped. Check the three repository secrets in Actions settings.');
  }
  const source = sourceUrl(env);
  const manual = origin && env.MANUAL_REFRESH === 'true';
  if (!manual && !/^[a-f0-9]{64}$/.test(env.PUBLISHED_HASH)) {
    throw new Error('Expected a lowercase SHA-256 hash of index.bjson.');
  }

  // The R2 public endpoint bypasses the cache. Retry failed reads, never a different revision.
  const delays = origin ? [0, 2, 5] : [3, 5, 10, 15, 30];
  for (const seconds of delays) {
    if (seconds) await pause(seconds * 1000);
    const current = await indexHash(source, get);
    if (!current) continue;
    if (!manual && current !== env.PUBLISHED_HASH) {
      console.log('R2 serves a different index. Skipping this revision.');
      return;
    }
    if (await indexHash(mirror, get) === current) {
      console.log(`EdgeOne already serves index.bjson with SHA-256 ${current}.`);
      return origin ? undefined : current;
    }
    if (origin) return current;
  }
  throw new Error(origin ? 'Could not read index.bjson from R2. Skipping the purge.'
    : 'The purge was submitted, but the mirrored index could not be verified before timeout.');
}

async function run(phase, env) {
  if (env.GITHUB_REPOSITORY?.toLowerCase() !== repository.toLowerCase() ||
      env.GITHUB_REF !== 'refs/heads/main' || !env.GITHUB_OUTPUT) {
    throw new Error('EdgeOne refresh requires the index repository’s main branch in GitHub Actions.');
  }
  if (phase === 'purge') {
    await purgeIndex(env);
    appendFileSync(env.GITHUB_OUTPUT, 'submitted=true\n');
    return;
  }
  const hash = await waitForIndex(phase, env);
  if (phase === 'origin' && hash) appendFileSync(env.GITHUB_OUTPUT, `ready_hash=${hash}\n`);
}

if (import.meta.main) {
  try {
    await run(process.argv[2], process.env);
  } catch (error) {
    if (process.env.MANUAL_REFRESH === 'true') {
      console.error(`::error::${error.message}`);
      process.exitCode = 1;
    } else {
      console.warn(`::warning::${error.message}`);
    }
  }
}
