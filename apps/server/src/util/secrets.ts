/**
 * Names of fields, headers, plugin args and query parameters that hold credentials. `auth` and `key` count as
 * words of their own (`X-Auth-Key`, `basic_auth`, `X-Functions-Key`), not inside `author`, `oauth_url` or
 * `keyword`.
 */
export const SECRET_KEYS =
  /pass(word)?|secret|token|hash|authorization|(^|[-_])auth([-_]|$)|credential|(^|[-_])key([-_]|$)|api[-_]?key|private[-_]?key|access[-_]?key|sig(nature)?$|cookie/i;

/** Absolute URLs (`scheme://…`); paths, host names and other text are not URLs here. */
function parseUrl(value: string): URL | null {
  return /^[a-z][a-z\d+.-]*:\/\//i.test(value) ? URL.parse(value) : null;
}

/**
 * A URL that `URL` cannot parse, such as a connection string with several hosts (`mongodb://u:p@h1:1,h2:2/db`):
 * scheme, user info (up to the last `@`), host and path, then query string and fragment.
 */
const LOOSE_URL = /^([a-z][a-z\d+.-]*:\/\/)(?:([^?#]*)@)?([^?#]*)(.*)$/is;

/** A URL without user info, query string and fragment, for showing where a check goes. Other text is kept. */
export function displayUrl(value: string): string {
  const u = parseUrl(value);
  if (!u) return value.replace(LOOSE_URL, '$1$3');
  if (!u.username && !u.password && !u.search && !u.hash) return value;
  u.username = '';
  u.password = '';
  u.search = '';
  u.hash = '';
  return u.href;
}

/**
 * Text with every URL in it shown like `displayUrl`, for error messages that quote one. Punctuation after a
 * URL (`(see https://…).`) stays text.
 */
export function scrubUrls(text: string): string {
  // A scheme starts at the first letter of its run (`1http://` too). Trying only that run's start keeps this
  // linear: the text comes from plugins and push senders, and may be one long run of letters and digits.
  return text.replace(
    /(?<![a-z\d+.-])([\d+.-]*)([a-z][a-z\d+.-]*:\/\/[^\s"'<>`]*[^\s"'<>`.,;:)\]}])/gi,
    (_, before: string, url: string) => before + displayUrl(url),
  );
}

/**
 * Replaces the password (or a user name standing alone, as tokens do) and the values of secret query
 * parameters in a URL with `mask`. Other text is kept.
 */
export function maskUrlSecrets(value: string, mask: string): string {
  // Also in the fragment, where OAuth redirects put `access_token`. Azure Functions take their key as `code`.
  const params = (part: string) =>
    part.replace(/([?#&])([^=&#]+)=([^&#]+)/g, (all, sep: string, name: string) =>
      SECRET_KEYS.test(name) || name.toLowerCase() === 'code' ? `${sep}${name}=${mask}` : all,
    );
  const u = parseUrl(value);
  if (!u) {
    return value.replace(
      LOOSE_URL,
      (_, scheme: string, user: string | undefined, host: string, rest: string) => {
        const info = user?.includes(':') ? user.replace(/:.*/s, `:${mask}`) : user && mask;
        return `${scheme}${info === undefined ? '' : `${info}@`}${host}${params(rest)}`;
      },
    );
  }
  const search = params(u.search);
  const hash = params(u.hash);
  if (!u.username && !u.password && search === u.search && hash === u.hash) return value;
  if (u.password) u.password = mask;
  else if (u.username) u.username = mask;
  u.search = search;
  u.hash = hash;
  // The setters percent-encode the mask; keep it readable.
  return u.href.replaceAll(encodeURIComponent(mask), mask);
}
