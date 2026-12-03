/**
 * An address a key may be sent to. Pure, with nothing of this computer in it (no node modules), so the page's first-run
 * wizard can judge a draft by the same rule the main process uses before it writes anything.
 */

/** An address a key may be sent to: https, or http only to this computer. Never credentials, file: or data:. */
export function validBaseURL(baseURL) {
  if (typeof baseURL !== 'string' || !baseURL || /\s/.test(baseURL)) return false;
  let url;
  try { url = new URL(baseURL); } catch { return false; }
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return Boolean(url.hostname);
  if (url.protocol !== 'http:') return false;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
}
