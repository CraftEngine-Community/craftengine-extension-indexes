import {appendFile} from 'node:fs/promises';
import {openBucket} from './r2.mjs';
import {publicBase} from './r2-config.mjs';
import {transportVersion} from './transport.mjs';

const url = `${publicBase({})}/index.json`;

// Use the same anonymous Node request as the public reader. Only report known metadata.
export async function checkAccess(send = fetch) {
  const result = {status: null, ray: '-', cache: '-', challenge: false, cors: false};
  const bucket = await openBucket({}, {
    readOnly: true, verifyCors: true,
    async send(request) {
      const response = await send(request);
      const {headers} = response;
      result.status = response.status;
      const ray = headers.get('cf-ray');
      const cache = headers.get('cf-cache-status');
      if (/^[a-f0-9]{12,32}(-[a-z]{3})?$/i.test(ray ?? '')) result.ray = ray;
      if (/^[A-Z_]{1,32}$/.test(cache ?? '')) result.cache = cache;
      result.challenge = headers.get('cf-mitigated') === 'challenge';
      result.cors = headers.get('access-control-allow-origin') === '*';
      return response;
    },
  });

  try {
    const {bytes} = await bucket.get('index.json');
    const manifest = JSON.parse(bytes);
    const map = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (manifest?.version !== 1 || manifest.transportVersion !== transportVersion ||
        !map(manifest.projects) || !map(manifest.records)) result.error = 'Unexpected index format';
  } catch {
    if (!result.status) result.error = 'Network error or redirect';
    else if (result.status !== 200) result.error = 'HTTP request rejected';
    else result.error = result.cors ? 'Unreadable index.json' : 'Missing wildcard CORS';
  }
  if (result.challenge) result.error = 'Cloudflare challenge';
  return result;
}

if (import.meta.main) {
  const {status, ray, cache, challenge, cors, error} = await checkAccess();
  const report = [
    `GET ${url}`, `HTTP ${status ?? '-'}`, `CF-Ray ${ray}`, `CF-Cache-Status ${cache}`,
    `cf-mitigated ${challenge ? 'challenge' : '-'}`, `CORS * ${cors ? 'yes' : 'no'}`,
  ];
  const outcome = error ?? 'Public index.json accessible';
  console.log(`::${error ? 'error' : 'notice'}::${outcome} | ${report.join(' | ')}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `## ${outcome}\n\n- ${report.join('\n- ')}\n`);
  }
  if (error) process.exitCode = 1;
}
