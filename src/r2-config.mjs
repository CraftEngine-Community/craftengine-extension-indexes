export function publicBase(env) {
  const value = env.R2_PUBLIC_BASE_URL?.trim() || 'https://craftengine-extension-indexes.gtemc.net';
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !/^https:\/\/[^/]/i.test(value) || /[\\?#\s]/.test(value) || url.username || url.password) {
    throw new Error('Set R2_PUBLIC_BASE_URL to a public HTTPS URL without credentials, query or fragment.');
  }
  const host = url.hostname.replace(/\.+$/, '');
  if (/(^|\.)(github\.com|githubusercontent\.com|github\.io)$/.test(host)) {
    throw new Error('R2_PUBLIC_BASE_URL cannot point to GitHub.');
  }
  if (host === 'craftengine-extension-indexes.gtemc.cn' && env.R2_EDGEONE_ENABLED !== 'true') {
    throw new Error('Switch the EdgeOne origin to R2 before enabling R2_EDGEONE_ENABLED.');
  }
  return url.href.replace(/\/+$/, '');
}
