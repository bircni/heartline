/** Names of fields, headers and plugin args that hold credentials. */
export const SECRET_KEYS = /pass(word)?|secret|token|hash|authorization|api[-_]?key|cookie/i;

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
