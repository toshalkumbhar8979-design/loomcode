// Shared SSRF guard for every tool that fetches a URL (webfetch, browser).
//
// The agent model decides which URLs to open, and prompt-injected page content
// can steer it toward "check http://169.254.169.254/latest/meta-data" or
// "read localhost:5984/_config". Those must fail closed:
//   - only http/https, never file:/ftp:/data: transport tricks
//   - loopback, link-local (cloud metadata!), RFC1918 private ranges, CGNAT,
//     IPv6 ULA/link-local and IPv4-mapped addresses are refused
//   - hostnames are resolved BEFORE connecting so a DNS name pointing into
//     internal space is caught (checking the literal hostname is not enough)
//
// Callers that follow redirects must re-check every hop.
const dnsPromises = require('dns').promises;

/**
 * True when an IPv4/IPv6 address string falls in a range the agent must never
 * fetch (loopback, link-local/metadata, private, CGNAT, malformed).
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateAddress(ip) {
  const s = String(ip || '').toLowerCase();
  // IPv6 handling first: exact forms and prefix families we care about.
  if (s.includes(':')) {
    let bare = s.replace(/^\[|\]$/g, '');
    if (bare === '::' || bare === '::1') return true;
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(bare);
    if (mapped) return isPrivateAddress(mapped[1]);
    if (/^f[cd][0-9a-f]{2}:/.test(bare)) return true;      // fc00::/7 ULA
    if (/^fe[89ab][0-9a-f]:/.test(bare)) return true;      // fe80::/10 link-local
    if (/^2001:db8:/.test(bare)) return true;              // documentation
    return false;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((x) => x > 255)) return true;                 // malformed -> refuse
  const [a, b] = o;
  return (
    a === 0 ||                                             // this-network
    a === 10 ||                                            // RFC1918
    a === 127 ||                                           // loopback
    (a === 100 && b >= 64 && b <= 127) ||                  // CGNAT 100.64/10
    (a === 169 && b === 254) ||                            // link-local / metadata
    (a === 172 && b >= 16 && b <= 31) ||                   // RFC1918
    (a === 192 && b === 168)                               // RFC1918
  );
}

/**
 * Resolve a URL's host and report whether every resolved address is public.
 * Unresolvable hosts fail closed (false).
 * @param {URL} u
 * @returns {Promise<boolean>}
 */
async function urlIsPublic(u) {
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return false;
  if (isPrivateAddress(host)) return false;
  let addrs;
  try {
    addrs = /** @type {{address: string}[]} */ (await dnsPromises.lookup(host, { all: true }));
  } catch {
    return false;
  }
  return addrs.length > 0 && addrs.every((a) => !isPrivateAddress(a.address));
}

module.exports = { isPrivateAddress, urlIsPublic };
