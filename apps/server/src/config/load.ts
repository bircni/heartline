import { readFile } from 'node:fs/promises';
import { formatDuration } from '@heartline/shared';
import { LineCounter, type YAMLError, parseDocument } from 'yaml';
import { z } from 'zod';
import { log } from '../util/log.ts';
import { type AppConfig, configSchema } from './schema.ts';

export class ConfigError extends Error {}

/** Replaces `${VAR}` and `${VAR:-default}` in all string values. Missing variables are an error. */
export function interpolateEnv(value: unknown, env: NodeJS.ProcessEnv, path = ''): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/gi, (_, name: string, fallback?: string) => {
      const v = env[name];
      if (v !== undefined && v !== '') return v;
      if (fallback !== undefined) return fallback;
      throw new ConfigError(`environment variable ${name} is not set (used at ${path || 'root'})`);
    });
  }
  if (Array.isArray(value)) return value.map((v, i) => interpolateEnv(v, env, `${path}[${i}]`));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, interpolateEnv(v, env, path ? `${path}.${k}` : k)]),
    );
  }
  return value;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Paths of keys in `input` that are missing from `output`: the schema drops keys it does not know. Top-level
 * `x-` keys are left out; like in docker-compose files, they hold anchors to merge elsewhere.
 */
function unknownKeys(input: unknown, output: unknown, path = ''): string[] {
  if (Array.isArray(input) && Array.isArray(output))
    return input.flatMap((v, i) => unknownKeys(v, output[i], `${path}[${i}]`));
  if (!isObject(input) || !isObject(output)) return [];
  return Object.entries(input).flatMap(([key, value]) => {
    if (!path && key.startsWith('x-')) return [];
    const at = path ? `${path}.${key}` : key;
    return Object.hasOwn(output, key) ? unknownKeys(value, output[key], at) : [at];
  });
}

/**
 * Where a YAML problem is and its kind. yaml's own messages quote the file (the lines around the problem,
 * the offending token), so a secret written into it would end up in the logs.
 */
function yamlIssue(issue: YAMLError, lines: LineCounter): string {
  const pos = issue.pos[0] >= 0 ? lines.linePos(issue.pos[0]) : null;
  const at = pos ? ` at line ${pos.line}, column ${pos.col}` : '';
  return `${at}: ${issue.code.toLowerCase().replaceAll('_', ' ')}`;
}

export function parseConfig(text: string, env: NodeJS.ProcessEnv = process.env): AppConfig {
  const lines = new LineCounter();
  // `<<: *defaults` is a plain key in YAML 1.2; merging it is what people writing it expect.
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false, merge: true });
  const [problem] = doc.errors;
  if (problem) throw new ConfigError(`status.yaml is not valid YAML${yamlIssue(problem, lines)}`);
  for (const warning of doc.warnings) log.warn(`status.yaml${yamlIssue(warning, lines)}`);
  let raw: unknown;
  try {
    raw = doc.toJS() ?? {};
  } catch (error) {
    // yaml names the missing anchor, which may be an unquoted secret (`password: *…`); its other reasons
    // (too many aliases) quote nothing.
    const { message } = error as Error;
    const reason = message.startsWith('Unresolved alias')
      ? 'an alias (*name) has no anchor; quote values that start with *'
      : message;
    throw new ConfigError(`status.yaml is not valid YAML: ${reason}`);
  }
  const input = interpolateEnv(raw, env);
  const result = configSchema.safeParse(input);
  if (!result.success) {
    throw new ConfigError(`status.yaml is invalid:\n${z.prettifyError(result.error)}`);
  }
  // A misspelt key would otherwise fall back to its default without a word, e.g. `publc: false`.
  const unknown = unknownKeys(input, result.data);
  if (unknown.length)
    log.warn('status.yaml has keys heartline does not know; they are ignored', { keys: unknown });
  // Shorter links work, but greylisting or a busy mail server can hold a mail back for minutes.
  const { subscribers } = result.data;
  if (subscribers.enabled && subscribers.confirmTtl < 10 * 60_000)
    log.warn('subscribers.confirmTtl is under 10m; a confirmation e-mail may arrive after its link expired', {
      confirmTtl: formatDuration(subscribers.confirmTtl),
    });
  // Not rejected, as a short reminder works; `reminderEvery: 30` meant as minutes floods every notifier.
  const { reminderEvery } = result.data.notifications;
  if (reminderEvery > 0 && reminderEvery < 60_000)
    log.warn(
      'notifications.reminderEvery is under 1m, so an outage sends a reminder with nearly every check (a number without a unit is milliseconds)',
      { reminderEvery: formatDuration(reminderEvery) },
    );
  return result.data;
}

export async function loadConfig(path: string, env: NodeJS.ProcessEnv = process.env): Promise<AppConfig> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ConfigError(`config file not found: ${path} (set CONFIG_PATH)`);
    }
    throw error;
  }
  return parseConfig(text, env);
}
