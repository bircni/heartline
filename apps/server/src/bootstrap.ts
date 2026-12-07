import { readFile, stat } from 'node:fs/promises';
import { sha256 } from './util/ids.ts';
import type { SiteInfo } from '@heartline/shared';
import { parse } from 'yaml';
import {
  type Auth,
  createAuth,
  dropUnreadableSigningKeys,
  forgetIdpTokens,
  mcpAvailable,
  migrateAuth,
  pruneOAuthClients,
  seedUsers,
} from './auth/auth.ts';
import { TokenService } from './auth/tokens.ts';
import { PluginRegistry } from './checks/plugins.ts';
import { ConfigError, parseConfig } from './config/load.ts';
import type { AppConfig, NotifierConfig, OidcProviderConfig } from './config/schema.ts';
import type { AppContext } from './context.ts';
import { type Db, openDb } from './db/index.ts';
import { migrate } from './db/migrations.ts';
import type { Env } from './env.ts';
import { NotifierService } from './notify/index.ts';
import { Scheduler } from './scheduler/scheduler.ts';
import { RateLimiter } from './api/rate-limit.ts';
import { AuditService, SYSTEM } from './services/audit.ts';
import { IncidentService } from './services/incidents.ts';
import { MaintenanceService } from './services/maintenance.ts';
import { GroupService } from './services/groups.ts';
import { TemplateService } from './services/templates.ts';
import { MonitorService } from './services/monitors.ts';
import { PushService } from './services/push.ts';
import { QueryService } from './services/queries.ts';
import { SoftwareService } from './software/service.ts';
import { type MailTransport, SubscriberService } from './services/subscribers.ts';
import { StatusEngine } from './status/engine.ts';
import { log } from './util/log.ts';

/** How often status.yaml is read for changes. */
const CONFIG_POLL_MS = 2_000;
/** How long status.yaml must stay unchanged before it is applied, so a half-written file is not. */
const CONFIG_SETTLE_MS = 500;
/** How long a config that failed to apply waits before it is tried again. */
const CONFIG_RETRY_MS = 60_000;

export interface Runtime extends AppContext {
  applyConfig(config: AppConfig): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface BootstrapOptions {
  env: Env;
  config: AppConfig;
  db?: Db;
  fetchImpl?: typeof fetch;
  /** Sends subscriber e-mails instead of SMTP (tests). */
  mailTransport?: MailTransport;
  /** Extra trusted origins for auth (the Vite dev server). */
  devOrigins?: string[];
}

/** How better-auth reaches an OIDC provider; read once at start. */
const reach = (p: OidcProviderConfig) =>
  JSON.stringify([p.discoveryUrl, p.clientId, p.clientSecret, p.scopes]);

/**
 * Settings read once at start, so a reload that changes them needs a restart: the public URL, and the OIDC
 * providers and how to reach them. Role mappings, auth.local and removing a provider apply at once.
 */
export function restartRequired(started: AppConfig, next: AppConfig): string[] {
  const providers = new Map(started.auth.oidc.map((p) => [p.id, reach(p)]));
  const changed: string[] = [];
  if ((started.site.baseUrl ?? '') !== (next.site.baseUrl ?? '')) changed.push('site.baseUrl');
  if (next.auth.oidc.some((p) => providers.get(p.id) !== reach(p))) changed.push('auth.oidc');
  return changed;
}

export async function bootstrap(opts: BootstrapOptions): Promise<Runtime> {
  const { env } = opts;
  let config = opts.config;
  if (env.mcpEnabled && !mcpAvailable(env))
    log.warn('MCP disabled: BASE_URL is not HTTPS (MCP authorization needs HTTPS or a loopback URL)', {
      baseUrl: env.baseUrl,
    });
  const db = opts.db ?? openDb(env.databaseUrl);
  await migrate(db.kysely);
  await migrateAuth(env, config, db);
  await forgetIdpTokens(db);

  const audit = new AuditService(db);
  const auth: Auth = createAuth(env, config, db, opts.devOrigins, () => config, audit);
  if (mcpAvailable(env)) await dropUnreadableSigningKeys(auth);
  const plugins = new PluginRegistry(env.pluginsDir);
  await plugins.load();
  const monitors = new MonitorService(db);
  const groups = new GroupService(db);
  const templates = new TemplateService(db);
  const notifier = new NotifierService(db, env.baseUrl, opts.fetchImpl);
  const maintenance = new MaintenanceService(db, monitors, notifier);
  const incidents = new IncidentService(db, monitors, notifier);
  const rateLimiter = new RateLimiter(db);
  const engine = new StatusEngine(db, notifier, incidents, maintenance);
  engine.audit = audit;
  monitors.beforeRemove = (m) => engine.stopAutomatic(m, 'The service is no longer monitored.');
  maintenance.audit = audit;
  const scheduler = new Scheduler(db, monitors, plugins, engine);
  const push = new PushService(db, monitors);
  scheduler.push = push;
  const software = new SoftwareService({
    db,
    monitors,
    notifier,
    isLeader: () => scheduler.isLeader,
    fetchImpl: opts.fetchImpl,
  });
  scheduler.onOutcome = (m, o) => software.observeCheck(m, o);
  scheduler.housekeepingTasks.push(
    {
      name: 'audit log',
      run: async (now) => {
        const pruned = await audit.prune(config.retention.auditDays, now);
        if (pruned) log.info('pruned audit log', { rows: pruned });
      },
    },
    {
      name: 'removed monitors',
      run: async (now) => {
        const purged = await monitors.purgeRemoved(now - config.retention.rawDays * 86_400_000);
        if (!purged) return;
        log.info('deleted monitors removed from status.yaml', { monitors: purged });
        // Windows that covered only these monitors went with them.
        await maintenance.reload();
      },
    },
    {
      name: 'rate limits',
      run: (now) =>
        rateLimiter.prune(
          Math.max(config.rateLimit.public.window, config.rateLimit.auth.window, 3_600_000),
          now,
        ),
    },
  );

  if (mcpAvailable(env))
    scheduler.housekeepingTasks.push({
      name: 'OAuth clients',
      run: async (now) => {
        const pruned = await pruneOAuthClients(db, now);
        if (pruned) log.info('removed OAuth clients that were never used', { clients: pruned });
      },
    });

  const site = (): SiteInfo => ({
    title: config.site.title,
    description: config.site.description ?? null,
    timezone: config.site.timezone,
    logoUrl: config.site.logoUrl ?? null,
    faviconUrl: config.site.faviconUrl ?? null,
    links: config.site.links,
    theme: config.site.theme,
  });
  const queries = new QueryService({
    db,
    monitors,
    groups,
    incidents,
    maintenance,
    site,
    rawRetentionDays: () => config.retention.rawDays,
    software: () => software.summaries(),
    security: () => software.security(),
  });
  engine.upstream = (m) => queries.upstream(m);
  const tokens = new TokenService(db);
  const subscribers = new SubscriberService({
    db,
    secret: env.authSecret,
    baseUrl: env.baseUrl,
    monitors,
    transportFactory: opts.mailTransport ? () => opts.mailTransport as MailTransport : undefined,
  });
  subscribers.isLeader = () => scheduler.isLeader;
  subscribers.audit = audit;
  incidents.listeners.push((e) => subscribers.onIncident(e));
  maintenance.listeners.push((e) => subscribers.onMaintenance(e));
  engine.transitionListeners.push((e) => subscribers.onStatus(e));
  scheduler.housekeepingTasks.push({ name: 'subscribers', run: (now) => subscribers.prune(30, now) });

  let needsRestart: string[] = [];
  const apply = async (next: AppConfig) => {
    needsRestart = restartRequired(opts.config, next);
    if (needsRestart.length)
      log.warn('status.yaml changed settings that take effect after a restart', { settings: needsRestart });
    config = next;
    notifier.configure(next.notifiers, next.site.title);
    incidents.notifyIncidents = next.notifications.incidents;
    maintenance.notifyChannels = next.notifications.maintenance;
    maintenance.reminderBeforeMs = next.maintenance.reminderBefore;
    maintenance.timeZone = next.site.timezone;
    const mailers = next.notifiers.filter((n) => n.type === 'email');
    const mailer = next.subscribers.email.notifier
      ? mailers.find((n) => n.id === next.subscribers.email.notifier)
      : mailers[0];
    if (next.subscribers.email.notifier && !mailer)
      log.warn('subscribers.email.notifier names no e-mail notifier; e-mail subscriptions are off', {
        notifier: next.subscribers.email.notifier,
      });
    subscribers.settings = {
      enabled: next.subscribers.enabled,
      events: SubscriberService.offered(next.subscribers.events),
      confirmTtlMs: next.subscribers.confirmTtl,
      ratePerMinute: next.subscribers.email.ratePerMinute,
      mailer: (mailer as Extract<NotifierConfig, { type: 'email' }> | undefined) ?? null,
    };
    subscribers.siteTitle = next.site.title;
    engine.settings = {
      timezone: next.site.timezone,
      recoveryNotifications: next.notifications.recovery,
      reminderEveryMs: next.notifications.reminderEvery,
    };
    scheduler.retentionDays = next.retention.rawDays;
    const nvdApiKey = next.software.nvdApiKey?.trim() || env.nvdApiKey;
    software.configure({
      enabled: next.software.enabled,
      refreshEveryMs: next.software.refreshEvery,
      kevRefreshEveryMs: next.software.kevRefreshEvery,
      sources: {
        osv: next.software.sources.osv,
        nvd: next.software.sources.nvd === 'auto' ? nvdApiKey !== null : next.software.sources.nvd,
        endoflife: next.software.sources.endoflife,
        kev: next.software.sources.kev,
        releases: next.software.sources.releases,
      },
      notifySecurity: next.notifications.security,
      nvdApiKey,
      githubToken: next.software.githubToken?.trim() || env.githubToken,
      offline: env.offline,
    });
    await plugins.load();
    await maintenance.reload();
    await groups.reconcile(next);
    // Only the instance that removed a monitor records it, so replicas do not repeat the entry.
    for (const m of await monitors.reconcile(next))
      await audit.record(SYSTEM, {
        action: 'monitor.delete',
        entityType: 'monitor',
        entityId: m.id,
        summary: `Removed monitor ${m.name} from status.yaml`,
      });
    await push.syncConfigTokens();
    await groups.prune(next);
    await templates.reconcile(next);
    await seedUsers(auth, next, db, audit);
  };
  // One apply at a time, so a slow one cannot be overtaken by the next and finish last.
  let applying: Promise<void> = Promise.resolve();
  const applyConfig = (next: AppConfig): Promise<void> => {
    const run = applying.then(() => apply(next));
    applying = run.catch(() => {});
    return run;
  };
  await applyConfig(config);

  let configTimer: NodeJS.Timeout | null = null;
  let reloading: Promise<void> | null = null;
  let refreshTimer: NodeJS.Timeout | null = null;
  let tickTimer: NodeJS.Timeout | null = null;

  const runtime: Runtime = {
    env,
    config: () => config,
    site,
    db,
    auth,
    tokens,
    plugins,
    monitors,
    push,
    groups,
    templates,
    maintenance,
    incidents,
    notifier,
    engine,
    scheduler,
    queries,
    software,
    audit,
    rateLimiter,
    subscribers,
    applyConfig,
    async start() {
      await scheduler.start();
      software.start();
      subscribers.start();
      // Other replicas change monitors, maintenance windows, groups and templates too. Refresh the caches
      // regularly, so the replica that runs the checks picks up new, paused and deleted monitors.
      refreshTimer = setInterval(() => {
        void monitors.reload().catch(() => {});
        void maintenance.reload().catch(() => {});
        void groups.reload().catch(() => {});
        void templates.reload().catch(() => {});
      }, 15_000);
      refreshTimer.unref();
      // Starts, ends and reminders of maintenance windows; only the leader moves them along.
      tickTimer = setInterval(() => {
        if (scheduler.isLeader)
          void maintenance.tick().catch((error) => log.error('maintenance tick failed', { error }));
      }, 15_000);
      tickTimer.unref();
      // Editors and ConfigMap updates replace the file, and a watch on it ends with the first
      // replacement, so the file is read on a timer instead.
      let applied: string | null = sha256(await readFile(env.configPath, 'utf8').catch(() => ''));
      // Content that did not apply: an invalid file waits for the next edit, a failed apply is retried.
      let skip: { hash: string; until: number } | null = null;
      const reload = async () => {
        const text = await readFile(env.configPath, 'utf8').catch(() => null);
        // A file written in place can be read half-way, so it waits until the file has stopped changing.
        // The time is taken after reading, so a write still going on shows; a time ahead of the clock
        // (a file from another host) is no reason to wait.
        const modified = (await stat(env.configPath).catch(() => null))?.mtimeMs;
        if (text === null || modified === undefined) return;
        const age = Date.now() - modified;
        if (age >= 0 && age < CONFIG_SETTLE_MS) return;
        const hash = sha256(text);
        if (hash === applied || (skip?.hash === hash && Date.now() < skip.until)) return;
        let next: AppConfig;
        try {
          next = parseConfig(text);
          // Nothing but blanks or comments: most likely a write in progress or a failed template step,
          // not a wish to drop every monitor.
          if (parse(text) == null) throw new ConfigError('status.yaml is empty');
        } catch (error) {
          skip = { hash, until: Infinity };
          log.error('status.yaml is invalid; keeping the running config', {
            error: (error as Error).message,
          });
          return;
        }
        try {
          await applyConfig(next);
        } catch (error) {
          // It may be half applied, so whatever comes next is applied, also the old text put back.
          applied = null;
          skip = { hash, until: Date.now() + CONFIG_RETRY_MS };
          log.error('applying status.yaml failed; trying again in a minute', {
            error: (error as Error).message,
          });
          return;
        }
        applied = hash;
        skip = null;
        log.info('reloaded status.yaml');
        // Every replica reloads; one entry is enough.
        if (scheduler.isLeader)
          await audit.record(SYSTEM, {
            action: 'config.reload',
            entityType: 'config',
            entityId: null,
            summary: needsRestart.length
              ? `Reloaded status.yaml; restart to apply ${needsRestart.join(', ')}`
              : 'Reloaded status.yaml',
            detail: needsRestart.length ? { restartRequired: needsRestart } : null,
          });
      };
      configTimer = setInterval(() => {
        reloading ??= reload().finally(() => {
          reloading = null;
        });
      }, CONFIG_POLL_MS);
      configTimer.unref();
    },
    async stop() {
      if (configTimer) clearInterval(configTimer);
      await reloading;
      if (refreshTimer) clearInterval(refreshTimer);
      if (tickTimer) clearInterval(tickTimer);
      await software.stop();
      await subscribers.stop();
      await scheduler.stop();
      await db.close();
    },
  };
  return runtime;
}
