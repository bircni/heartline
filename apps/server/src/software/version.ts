/** Version strings as seen in the wild: `v1.24.3`, `11.0.1+gitea-1.22.0`, `RELEASE.2025-01-20T14-49-07Z`, `16.2`. */

export interface ParsedVersion {
  parts: number[];
  /** Pre-release segments (`rc1` → ['rc', 1]); null for a final release. */
  pre: (string | number)[] | null;
  /** Post-release segments (`.post1` → ['post', 1], OpenSSL `1.1.1w` → ['w']); these sort after the release. */
  post: (string | number)[] | null;
  raw: string;
}

/** Vendor builds of a Kubernetes release (`v1.30.4-eks-a737599`, `v1.30.5-gke.1014001`) count as that release. */
const VENDOR = new Set(['eks', 'gke']);
/** PEP 440 `1.0.post1`, OpenSSH `9.6p1`. */
const POST = new Set(['post', 'p']);

/** Reads `a.b.0.c` style paths; array indexes are numeric segments. An empty path is the root. */
export function readPath(value: unknown, path: string): unknown {
  if (path === '' || path === '.') return value;
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc === null || acc === undefined) return undefined;
    if (Array.isArray(acc) && /^\d+$/.test(key)) return acc[Number(key)];
    return typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined;
  }, value);
}

/** Normalises a raw version: trims, drops a leading `v`, build metadata and anything after whitespace. */
export function cleanVersion(raw: string): string {
  let v = raw.trim();
  v = v.split(/\s+/)[0] ?? '';
  v = v.replace(/^[vV](?=\d)/, '');
  const plus = v.indexOf('+');
  if (plus > 0) v = v.slice(0, plus);
  v = v.replace(/[^0-9A-Za-z.-]/g, '');
  return v.replace(/\.+$/, '');
}

/** How NVD writes MinIO's `RELEASE.2023-03-20T20-16-18Z`: `2023-03-20t20-16-18z`. A date, not 2023 and a suffix. */
export const RELEASE_DATE = /^\d{4}-\d\d-\d\dt\d\d-\d\d-\d\dz$/i;

export function parseVersion(input: string): ParsedVersion {
  const raw = cleanVersion(input);
  const m = RELEASE_DATE.test(raw) ? null : /^(\d+(?:\.\d+)*)(.*)$/.exec(raw);
  if (!m) {
    // No leading numeric run: fall back to every numeric run (MinIO RELEASE.2025-01-20T14-49-07Z).
    const nums = raw.match(/\d+/g) ?? [];
    return { parts: nums.map(Number), pre: null, post: null, raw };
  }
  const parts = (m[1] as string).split('.').map(Number);
  const rest = m[2] as string;
  const suffix = rest.replace(/^[-.]/, '');
  let pre: (string | number)[] | null = null;
  let post: (string | number)[] | null = null;
  if (suffix) {
    const segs = suffix
      .split(/[.-]/)
      .flatMap((seg) => seg.match(/\d+|[A-Za-z]+/g) ?? [])
      .map((s) => (/^\d+$/.test(s) ? Number(s) : s.toLowerCase()));
    const head = typeof segs[0] === 'string' ? segs[0] : '';
    // A lone letter right after the number is an OpenSSL patch letter (`1.1.1w`), not an alpha.
    if (POST.has(head) || /^[a-z]$/i.test(rest)) post = segs;
    else if (!VENDOR.has(head)) pre = segs;
  }
  return { parts, pre, post, raw };
}

function compareSegments(a: (string | number)[], b: (string | number)[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return x < y ? -1 : 1;
    } else if (typeof x === 'number') return -1;
    else if (typeof y === 'number') return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Pre-releases sort before the release, post-releases after it. */
const stage = (v: ParsedVersion): number => (v.pre ? 0 : v.post ? 2 : 1);

/**
 * Tolerant semver-ish comparison: `1.24` equals `1.24.0`, `1.24.0-rc1` is older than `1.24.0`,
 * `1.0.post1` and `1.1.1w` are newer than `1.0` and `1.1.1`.
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const n = Math.max(pa.parts.length, pb.parts.length);
  for (let i = 0; i < n; i++) {
    const x = pa.parts[i] ?? 0;
    const y = pb.parts[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (stage(pa) !== stage(pb)) return stage(pa) < stage(pb) ? -1 : 1;
  const c = compareSegments(pa.pre ?? pa.post ?? [], pb.pre ?? pb.post ?? []);
  return c < 0 ? -1 : c > 0 ? 1 : 0;
}

/** True when `cycle` (e.g. `1.24` or `16`) is a numeric prefix of `version`. */
export function sameCycle(version: string, cycle: string): boolean {
  const v = parseVersion(version).parts;
  const c = parseVersion(cycle).parts;
  if (c.length === 0 || c.length > v.length) return false;
  return c.every((p, i) => v[i] === p);
}

/** Number of patch releases between two versions that differ only in their last numeric part. */
export function patchesBehind(version: string, latest: string): number | null {
  const v = parseVersion(version).parts;
  const l = parseVersion(latest).parts;
  if (v.length === 0 || v.length !== l.length) return null;
  for (let i = 0; i < v.length - 1; i++) if (v[i] !== l[i]) return null;
  const diff = (l.at(-1) as number) - (v.at(-1) as number);
  return diff > 0 ? diff : 0;
}

export interface VersionExtractor {
  json?: string | undefined;
  header?: string | undefined;
  regex?: string | undefined;
}

export interface ProbeResponse {
  status: number;
  headers: Headers;
  body: string;
}

/** Starts with a number, or is a MinIO-style `RELEASE.<date>`. */
const VERSION_SHAPE = /^(?:\d|RELEASE\.\d)[0-9A-Za-z.-]*$/;

/** True for a cleaned string that looks like a version rather than a word (`testing`, `latest`). */
export const isVersion = (v: string): boolean => VERSION_SHAPE.test(v);

/** Words that name no release. */
const PLACEHOLDERS = new Set(['latest', 'stable', 'unknown']);

/**
 * Looser than `isVersion`, for cleaned versions a push, a plugin or the config reports: a commit hash or
 * `r1234` is kept, a placeholder word or a value starting with `-` or `.` is not.
 */
export const isReportedVersion = (v: string): boolean =>
  /^[0-9A-Za-z]/.test(v) && !PLACEHOLDERS.has(v.toLowerCase());

/**
 * Cleans a version a push, a plugin or the config reports, which may be a tool's whole `--version` line:
 * the first word that looks like a version (`myapp 1.2.3` → `1.2.3`), otherwise the first word.
 */
export const cleanReportedVersion = (raw: string): string =>
  raw.trim().split(/\s+/).map(cleanVersion).find(isVersion) ?? cleanVersion(raw);

/**
 * Pulls a version out of a response: a header, a JSON path or the body, optionally refined by a regex
 * whose capture groups are joined with dots (`{"major":1,"minor":2}` → `1.2`).
 */
export function extractVersion(ex: VersionExtractor, res: ProbeResponse): string | null {
  let source: string | null = null;
  if (ex.header) {
    source = res.headers.get(ex.header);
  } else if (ex.json !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      return null;
    }
    const value = readPath(parsed, ex.json);
    if (value === null || value === undefined) return null;
    if (typeof value === 'object') {
      const o = value as Record<string, unknown>;
      // Immich-style {major, minor, patch}
      if ('major' in o && 'minor' in o) {
        source = [o.major, o.minor, o.patch].filter((p) => p !== undefined && p !== null).join('.');
      } else source = JSON.stringify(value);
    } else source = String(value);
  } else {
    source = res.body;
  }
  if (source === null) return null;
  if (ex.regex) {
    const m = new RegExp(ex.regex).exec(source);
    if (!m) return null;
    const groups = m.slice(1).filter((g): g is string => g !== undefined);
    source = groups.length ? groups.join('.') : m[0];
  }
  const cleaned = cleanVersion(source);
  return isVersion(cleaned) ? cleaned.slice(0, 100) : null;
}
