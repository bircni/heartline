import { type MonitorSpec, findProvider, formatDuration } from '@heartline/shared';
import { SECRET_KEYS, displayUrl } from '../util/secrets.ts';
import { checkHttp } from './http.ts';
import { checkDns, checkIcmp, checkTcp, checkTls } from './network.ts';
import type { PluginRegistry } from './plugins.ts';
import { checkProvider } from './provider.ts';
import { type CheckOutcome, down, errorMessage } from './types.ts';

export async function runCheck(
  spec: MonitorSpec,
  plugins: PluginRegistry,
  parent?: AbortSignal,
): Promise<CheckOutcome> {
  // A check that throws instead of reporting (a DNS server that is no IP, a NUL in a plugin arg) would
  // record nothing, and the service would keep its last status.
  try {
    // Plugins enforce their own timeout (manifest vs. monitor), everything else uses the monitor timeout.
    const signal =
      spec.type === 'plugin'
        ? (parent ?? new AbortController().signal)
        : AbortSignal.any([AbortSignal.timeout(spec.timeout), ...(parent ? [parent] : [])]);
    switch (spec.type) {
      case 'http':
        return await checkHttp(spec, signal);
      case 'tcp':
        return await checkTcp(spec, signal);
      case 'dns':
        return await checkDns(spec, signal);
      case 'tls':
        return await checkTls(spec, signal);
      case 'icmp':
        return await checkIcmp(spec, signal);
      case 'plugin':
        return await plugins.run(spec, signal);
      case 'provider':
        return await checkProvider(spec, signal);
      case 'push':
        // Push monitors are not polled; the scheduler watches for missing heartbeats instead.
        return { status: 'unknown', latencyMs: null, message: 'push monitors report in themselves' };
    }
  } catch (error) {
    return down(errorMessage(error));
  }
}

/** Where a check goes, for display (also to anonymous visitors): without credentials or secret plugin args. */
export function describeTarget(spec: MonitorSpec): string {
  switch (spec.type) {
    case 'http':
      return displayUrl(spec.url);
    case 'tcp':
    case 'tls':
      return `${spec.host}:${spec.port}`;
    case 'dns':
      return `${spec.host} (${spec.record}${spec.server ? ` @${spec.server}` : ''})`;
    case 'icmp':
      return spec.host;
    case 'plugin':
      return [
        spec.plugin,
        ...Object.entries(spec.args)
          .filter(([k]) => !SECRET_KEYS.test(k))
          .map(([k, v]) => `${k}=${typeof v === 'string' ? displayUrl(v) : v}`),
      ].join(' ');
    case 'provider': {
      const preset = findProvider(spec.provider);
      const where = spec.url ? displayUrl(spec.url) : (preset?.homepage ?? preset?.name ?? spec.provider);
      return spec.components.length ? `${where} (${spec.components.join(', ')})` : where;
    }
    case 'push':
      return spec.heartbeat ? `heartbeat every ${formatDuration(spec.interval)}` : 'webhook';
  }
}
