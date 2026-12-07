# Configuration

Everything lives in one `status.yaml`; `${VAR}` and `${VAR:-default}` are read from the environment.
Monitors defined there are read-only in the UI. YAML anchors and merge keys (`<<: *defaults`) work for
settings several monitors share; keys heartline does not know are ignored and named in a warning in the
log, except top-level keys starting with `x-`, a place for such anchors (`x-defaults: &defaults {...}`).
[`status.example.yaml`](../status.example.yaml) is a complete starting point. The `auth` block
(local accounts, seeded users, OIDC sign-in) is described in [auth.md](auth.md), `software` in
[software.md](software.md) and `subscribers` in [subscribers.md](subscribers.md).

heartline reads the file every two seconds and applies a change once the file has not changed for half a
second, also when an editor or a ConfigMap update replaces it. With Docker, mount the directory that holds
it, not the file alone: a file mount keeps the old file after an editor replaced it. An invalid file, or
one that is empty or holds only comments, is reported in the log and the running config stays; a change
that fails to apply, for example while the database is unreachable, is tried again a minute later or as
soon as the file changes. Only `site.baseUrl` and the connection settings of OIDC providers need a
restart (the log and the audit log say so).

## Site

```yaml
site:
  title: Homelab status
  description: Availability of self-hosted services
  timezone: Europe/Berlin # IANA name; days, ranges, reports and every time on the page follow it
  # baseUrl: https://status.example.com   # defaults to BASE_URL; read at start
  # logoUrl: https://example.com/logo.svg
  # faviconUrl: https://example.com/favicon.png   # browser tab icon
  # ogImage: https://example.com/preview.png      # picture for link previews
  # links:                                        # http(s), mailto or /path
  #   header: [{ label: Website, url: https://example.com }]
  #   footer: [{ label: Imprint, url: https://example.com/imprint }]
  public: true # false: the status page and public API need a signed-in user or a token
  showVersions: false # show running versions to anonymous visitors (vulnerabilities never are)
  theme: green # default colour: green, blue, violet, amber or rose; visitors can pick their own

retention:
  rawDays: 30 # raw check results; daily rollups are kept as long as their monitor
  auditDays: 365 # audit log entries
```

```yaml
layout: # parts of the public overview, all on by default
  pastIncidents: true # the last 15 days of resolved incidents, day by day
  subscribeDialog: true # Subscribe opens a dialog with e-mail and feeds (off: goes to /subscribe)
  statusLabels: true # every service shows its description as a "?" tooltip
  incidentBox: true # open incidents show as boxes with all updates in place of the status banner
```

Each page's title and description are put into the HTML by the server, so link previews in chat apps and
search engines show the incident or service. Private sites only show the site title and are not indexed.

## Monitors

```yaml
groups:
  - name: Code
    id: code # optional; derived from the name (`Core services` → `core-services`)
    description: Git hosting and CI # optional tooltip next to the group name
    collapsed: false # true: one rolled-up row until a visitor opens it
    hideUnlessDegraded: false # true: hidden from visitors while every service in it is operational
    monitors:
      - id: gitea
        name: Gitea
        type: http # http | tcp | dns | tls | icmp | plugin | provider
        url: https://git.example.com/api/healthz
        interval: 60s
        timeout: 10s
        failureThreshold: 2 # consecutive failures before it counts as down
        degradedAfter: 800ms # slower responses count as degraded
        expect: { status: [200], json: { status: pass } }
        notify: [teams] # empty = all channels
        autoIncident: true # open/resolve an incident automatically
        dependsOn: [github] # their outages are shown and alerted as the likely cause
```

| Type       | Fields                                                                                                                                                                 |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `http`     | `url`, `method`, `headers`, `body`, `followRedirects`, `ignoreTls`, `expect.status`, `expect.bodyContains`, `expect.bodyRegex`, `expect.json` (`path.to.field: value`) |
| `tcp`      | `host`, `port`                                                                                                                                                         |
| `dns`      | `host`, `record` (A, AAAA, CNAME, MX, TXT, NS, SRV), `server` (an IP, optionally with `:port`), `expect`                                                               |
| `tls`      | `host`, `port` (443), `servername`, `minDays` (degraded below)                                                                                                         |
| `icmp`     | `host`                                                                                                                                                                 |
| `plugin`   | `plugin`, `args`, see [plugins](../plugins/README.md)                                                                                                                  |
| `provider` | `provider`, `url`, `components`, `window`, `m365`, see [third-party services](#third-party-services)                                                                   |
| `push`     | `interval` (expected heartbeat), `grace`, `heartbeat`, `token`, see [push monitors](#push-monitors)                                                                    |

Durations take a unit: `800ms`, `30s`, `5m`, `1h30m`, `1d`. A number without one counts as
milliseconds, so write `interval: 60s`, not `interval: 60`. `interval` is at least `1s` and `timeout`
between `100ms` and `24d`.

Add a `software` block to track the running version and its vulnerabilities, see
[software.md](software.md).

A monitor removed from `status.yaml` leaves the page, but its history (checks, daily bars, incidents,
software versions) is kept for `retention.rawDays`. Put it back with the same `id`, after a typo or an
undone rename, and it returns with its history; after that time the history is deleted. Each removal is
in the audit log. A monitor created in the UI with the same `id` takes the history over, but not the push
URL.

Each service page shows where its check goes: URLs without user info, query string and fragment, and
plugins by name. Signed-in users also see the plugin's args, leaving out those named like credentials
(`token`, `secret`, `pass`, `auth`, `key`). The path is shown as written, so a token in it
(`/bot<token>/getMe`, a secret webhook path) is public. The messages of recent checks (error text,
plugin output) are shown to signed-in users only; an automatic incident says that checks are failing and
names a likely upstream cause, not the message. The admin area masks secrets in monitor specs (headers,
plugin args, URL passwords and tokens), also for admins; see the [API](api.md).

Groups from `status.yaml` come first, in file order, and are read-only in the UI. Admins can add more
groups under _Groups_ (or `POST /api/v1/admin/groups`), and a monitor created in the UI with a new group
name creates that group. A collapsed group shows its worst status, uptime and a history summed over its
services; each visitor's open or closed choice is remembered in their browser. A group removed from
`status.yaml` that UI-created monitors still use stays, as a UI-managed group. Two groups whose names give
the same id (names without Latin letters all give `group`) need their own `id`; when a group gets a new id,
UI-created monitors stay with the group of the same name. A group with its own `id` keeps its UI-created
monitors when it is renamed.

## Push monitors

```yaml
- { id: nightly, name: Nightly backup, type: push, interval: 1d, grace: 30m }
- { id: alerts, name: Alertmanager, type: push, heartbeat: false }
- { id: etl, name: ETL, type: push, interval: 1h, token: '${ETL_PUSH_TOKEN}' } # fixed URL from status.yaml
```

The service reports in instead of being checked, through a secret URL: `GET` or `POST
/api/v1/push/<token>`. A monitor created in the UI shows its URL once; _New URL_ replaces it. Monitors from
`status.yaml` get a URL there, or use a fixed `token` (24+ characters, best from an environment variable).
Removing the `token` from the file stops its URL from working; the last push still counts, and _New URL_ gives
the monitor a new one.

- **Heartbeat** (default): every push counts as a successful check; when none arrives within `interval`
  plus `grace` (default 1m), the service is down until the next one. For cron jobs and backups:
  `curl -fsS -m 10 --retry 3 https://status.example.com/api/v1/push/<token>`.
- **Webhook** (`heartbeat: false`): the status stays what the last push said. Alertmanager and Grafana
  payloads work as they are (`status: firing|resolved`, `state: alerting|ok`).

Pushes take `status` or `state` (up, ok, resolved, degraded, warning, down, firing, alerting, error,
maintenance; default up), `msg` or `message`, `latencyMs` and `version`, as query parameters, a form or
JSON. A body starting with `{` is read as JSON whatever its content type, so `curl -d '{"status":"down"}'`
works; if it is not valid JSON, it is refused with `400` rather than recorded as up. Any other body that
is not a form counts as a plain heartbeat. URLs in the message are shown without user info, query string
and fragment. A `version` is cleaned like a probed one (`v1.24.3 (abc123)` becomes `1.24.3`), and from a
whole `--version` line the first word that looks like a version is used (`myapp 1.24.3` becomes
`1.24.3`); `latest`, `stable`, `unknown` and values starting with `-` or `.` are ignored and shown as the
probe error. The URL is the credential, so it works on private status pages too. Pushes are limited per
address (`rateLimit.push`, default 120 per minute).

## Incident templates

```yaml
templates:
  - id: db-failover # optional; derived from the name
    kind: incident
    name: Database failover # shown in the template picker
    title: Database failover in progress
    body: We are switching to the standby database. **Writes may fail** for a few minutes. # Markdown
    status: identified
    impact: major # optional; without it the impact follows the services
    services: [{ id: api, status: down }, web] # a bare id takes its status from the impact
  - kind: maintenance
    name: Patch day
    title: Monthly OS patches
    body: Hosts reboot one at a time.
    duration: 2h # at most 36500d
    services: [web, api]
```

Templates from `status.yaml` are read-only in the UI; more can be added under _Templates_.

## Incidents

An incident lists the services it affects, each with a status: operational, degraded performance,
partial outage or major outage. While the incident is open, the status page shows that status instead
of what the checks report (the checks keep running and uptime is still measured from them). Each update
can change these statuses. The incident's impact follows its worst service unless set by hand, and keeps
the worst it reached. An incident without services counts with its impact (`none` changes nothing).

With `autoIncident`, a service that goes down opens an automatic incident, which is resolved when the
service recovers, or when it is paused, deleted or removed from `status.yaml`, since no check would
resolve it then. Turning `autoIncident` off only stops new ones: an open automatic incident still resolves
when the service recovers. A check run by hand on a paused service shows its result without recording it.
Older versions left the incident open when its service was deleted; such an incident names no services and
has to be resolved by hand.

Updates, postmortems and maintenance descriptions are Markdown. An incident or update dated in the past
(`createdAt`) is a write-up after the fact: it lands at its own time and never notifies anyone.
Postmortems stay drafts until published; then they appear on the incident page.

## Maintenance

```yaml
maintenance:
  reminderBefore: 1h # reminder before a window starts; 0 sends none
```

A window goes _scheduled_ → _in progress_ → _verifying_ → _completed_. It starts and completes on its own
at the planned times (also from verifying); editors can post updates in between, for example to verify or
to finish early. Moving a running or completed window to a later time schedules it again; that is not
announced, so post an update to tell people. Services in a running window show maintenance, send no alerts
and do not count against uptime; one that is still down or degraded when the window ends alerts right
away. The channels hear about scheduling (when asked to), the reminder, the start, the end and posted
updates; set `notifications.maintenance: false` to turn that off. A start or end noticed more than 15
minutes late, e.g. after downtime, is recorded without notifying. Each window has a public page at
`/maintenance/<id>`; its description is Markdown.

Recurring windows start and complete each occurrence on their own and take no manual updates. Their rule
is an RFC 5545 RRULE such as `FREQ=WEEKLY;BYDAY=SU` that starts at most 24 times a day: `FREQ=HOURLY` (or
`MINUTELY` in whole hours) with at most one `BYMINUTE` and `BYSECOND`, or a slower `FREQ` with up to 24
combinations of `BYHOUR`, `BYMINUTE` and `BYSECOND`. It must occur within ten years of the window's start.
It runs in the site's time zone, so a window at 02:00 stays at 02:00 across daylight saving time,
`BYDAY=SU` means Sunday there and `UNTIL` is a local time there. Hourly rules follow the local clock too,
so they skip a run when the clocks go back. Earlier versions repeated rules in UTC; in other zones,
existing windows now keep the local time and day of their first start, which can move later occurrences
by an hour or a day and an `UNTIL` by the zone's offset. A stored rule that cannot run is ignored, with a
warning in the log, until the window is edited.

A window without services covers every service; deleting a service deletes the windows that covered only
that service. A service removed from `status.yaml` keeps them while its history is kept, and they are
deleted with that history after `retention.rawDays`.

## Third-party services

`provider` monitors follow the status the provider itself publishes: Atlassian, GitHub,
Google Workspace, Slack, the Microsoft 365 health of your own tenant, and so on. They show up in
their own _Third-party services_ section and never change your overall status or headline; neither
does an incident that names only third-party services, such as their automatic incidents.

```yaml
groups:
  - name: Third-party
    monitors:
      - { id: jira, name: Jira, type: provider, provider: atlassian-jira }
      - { id: github, name: GitHub, type: provider, provider: github, components: [Actions, Git Operations] }
      - {
          id: workspace,
          name: Google Workspace,
          type: provider,
          provider: google-workspace,
          components: [Gmail],
        }
      - { id: vendor, name: Vendor, type: provider, provider: statuspage, url: https://status.vendor.com }
      - id: m365
        name: Microsoft 365
        type: provider
        provider: m365
        components: [Exchange Online, Microsoft Teams]
        m365:
          tenantId: ${M365_TENANT_ID}
          clientId: ${M365_CLIENT_ID}
          clientSecret: ${M365_CLIENT_SECRET}
```

| Provider                                                                                                                                                    | Source                                        | `components` filters on |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ----------------------- |
| `atlassian`, `atlassian-jira`, `atlassian-jira-service-management`, `atlassian-confluence`, `atlassian-bitbucket`, `atlassian-trello`, `atlassian-opsgenie` | Atlassian Statuspage                          | components or groups    |
| `github`, `cloudflare`, `digitalocean`, `discord`, `dropbox`, `netlify`, `npm`, `sentry`, `twilio`, `vercel`, `zoom`                                        | Atlassian Statuspage                          | components or groups    |
| `statuspage` + `url`                                                                                                                                        | any Atlassian Statuspage                      | components or groups    |
| `google-workspace`, `google-cloud`                                                                                                                          | Google status dashboard                       | products                |
| `slack`                                                                                                                                                     | Slack status API                              | services                |
| `m365` + `m365`                                                                                                                                             | Microsoft Graph service health of your tenant | services                |
| `azure`                                                                                                                                                     | Azure status feed                             | words in the title      |
| `feed` + `url`                                                                                                                                              | any RSS or Atom feed                          | words in the title      |

- Component states map to operational, degraded (degraded performance, partial outage), down
  (major outage) and maintenance. The message names the affected parts and links the open incident.
- When the status source cannot be read, the check reports **unknown**: no alert, and the check
  does not count for or against uptime. Returning to the last known state does not alert again.
- Defaults differ from your own monitors: `interval: 5m`, `failureThreshold: 1`.
- Feeds have no severity, so open entries count as degraded. Entries newer than `window` (6h; every
  entry for Azure) count as open, unless the title says resolved, completed, mitigated or restored.
- Microsoft 365 needs an app registration with the application permission
  `ServiceHealth.Read.All` (admin consent). The admin API never returns the client secret.

Add `dependsOn` to your own monitors to connect them: when GitHub is down, your CI row shows
"via GitHub", and its alerts say `Likely cause: GitHub is down.`

## Notifications

```yaml
notifiers:
  - { id: teams, type: teams, webhookUrl: '${TEAMS_WEBHOOK_URL}' }
  - id: email
    type: email
    from: status@example.com
    to: [ops@example.com]
    smtp: { host: smtp.example.com, port: 587, user: '${SMTP_USER}', password: '${SMTP_PASSWORD}' }
  - { id: hook, type: webhook, url: https://example.com/hook }

notifications: { recovery: true, incidents: true, reminderEvery: 1h, maintenance: true }
```

`reminderEvery` repeats the down notification while an outage lasts; `0`, the default, turns it off.
Under `1m` logs a warning, since a reminder then goes out with nearly every check.

Visitors can subscribe to e-mails too; see [subscribers](subscribers.md).

**Microsoft Teams**: in the channel, open _Workflows_ and pick _Post to a channel when a webhook request
is received_. Use that URL as `webhookUrl`.

## Embedding

```yaml
embed:
  enabled: true # false: browsers on other sites cannot frame /embed or load the widget, badges, read API
  frameAncestors: ['*'] # sites that may show /embed in a frame, e.g. [https://intranet.example.com]
```

By default any website can show your status. The admin page _Embed & badges_ has these snippets with
your own address:

```html
<iframe
  src="https://status.example.com/embed"
  title="Status"
  style="width:100%;height:160px;border:0"
></iframe>
<script type="module" src="https://status.example.com/widget.js" data-position="bottom-left"></script>
```

- **Status frame** (`/embed`): the current status, open incidents and running maintenance. `?theme=light`
  or `?theme=dark` fixes its appearance. Only `/embed` may be framed, and only by the sites in
  `frameAncestors` (CSP `frame-ancestors`); every other page refuses to be framed.
- **Notice widget** (`widget.js`): a small box in a corner of your site while an incident is open or
  maintenance is running, nothing otherwise. It reads `/api/v2/summary.json` every minute.
  `data-position` is `bottom-left` or `bottom-right`, `data-theme` is `auto`, `light` or `dark`.
- **Badges**: `/api/v1/badge/<id>.svg` shows a service's uptime over the last 30 days (`?days=` for
  another range); `?kind=version` shows its running version where visitors may see versions
  (`site.showVersions`).

So that other sites can load them, the widget, badges, feeds and the public read API (`/api/v2/…`, and
site, overview, services, incidents and maintenance under `/api/v1`) answer any origin with
`Access-Control-Allow-Origin: *`, never with cookies. Admin, sign-in and MCP routes never do. With
`enabled: false`, `/embed` cannot be framed and browsers on other sites cannot load the others. That only
binds browsers: feed readers and image proxies, such as GitHub's for a badge in a README, fetch from their
servers and still get them.

On a private site (`site.public: false`) the read API, badges and feeds need a signed-in user or an API
token. Browsers send the sign-in cookie with the frame and badges only on pages under the same domain (a
frame on intranet.example.com showing status.example.com). On other sites the frame says the page is
private and badges do not load; the widget never sends the cookie and shows nothing.

## Audit log

Admins find every change under _Audit log_ (`GET /api/v1/admin/audit`, MCP `list_audit_log`): who created,
edited or deleted monitors, incidents, maintenance, users and tokens, from the web, an API token or MCP.
Automatic incidents, `status.yaml` reloads and monitors removed from it are recorded as _automatic_.
Secrets in the recorded values (passwords, tokens, client secrets, auth headers) are replaced by
`[redacted]`; monitor specs are recorded masked like the admin API shows them, URL credentials included,
and request bodies are always masked.

## Rate limits

```yaml
rateLimit:
  enabled: true
  public: { max: 300, window: 1m } # anonymous API, feed and badge reads per IP and replica
  auth: { max: 10, window: 1m } # sign-in, OAuth client registration and metadata fetches per IP, all replicas together
  push: { max: 120, window: 1m } # push monitor reports per IP, all replicas together
  subscribe: { max: 10, window: 10m } # subscription sign-ups per IP, all replicas together
  trustProxy: false # behind a reverse proxy or ingress: true, or the number of proxies that add to X-Forwarded-For
```

A `window` is at least `1s`. Signed-in users and API tokens are not limited on reads. Over the limit,
the API answers `429` with `Retry-After`. Limits count per IPv4 address and per IPv6 /64 network, since an
IPv6 host can usually pick any address in its /64.

Behind a reverse proxy or ingress every visitor would share the proxy's address, so set `trustProxy`.
Each proxy adds the address it sees at the end of `X-Forwarded-For`, and heartline reads it from the right:
`true` trusts the one proxy in front of heartline and takes the last entry, a number trusts that many
proxies, for example `2` for a CDN in front of an ingress. Count only the proxies that add an entry (L7
proxies and CDNs); L4 load balancers and proxies that pass the header on unchanged do not count, and
counting one too many lets the client pick its address again. Entries further left come from the client
and are ignored. An entry with a port (`a.b.c.d:port`, `[v6]:port`) counts as its address; anything else
that is not an IP address falls back to the connection's. Without `X-Forwarded-For`, `X-Real-IP` is used.
The audit log records the same address. Only enable it when clients can reach heartline through the
proxies alone, or they can send their own header.

## Environment

| Variable                    | Default                                                                                               |
| --------------------------- | ----------------------------------------------------------------------------------------------------- |
| `BASE_URL`                  | `http://localhost:$PORT`. Public URL, used for links, OAuth and the MCP resource; may have a sub-path |
| `MCP_ENABLED`               | `true`; `false` turns MCP off. MCP is also off when `BASE_URL` is plain HTTP and not loopback         |
| `AUTH_SECRET`               | required; 32+ random characters (`openssl rand -hex 24`). Only optional in development, see below     |
| `NODE_ENV`                  | unset; `production` (set in the container) always requires `AUTH_SECRET`                              |
| `DATABASE_URL`              | `sqlite:./data/status.db` or `postgres://…`                                                           |
| `CONFIG_PATH`               | `status.yaml`                                                                                         |
| `PLUGINS_DIR`               | `plugins`                                                                                             |
| `PORT`, `HOST`              | `3000`, `0.0.0.0`                                                                                     |
| `WEB_DIST`                  | `../web/dist`; empty disables serving the UI                                                          |
| `LOG_LEVEL`, `LOG_FORMAT`   | `info`, text (`json` in the container)                                                                |
| `NVD_API_KEY`               | unset; raises the NVD rate limit for vulnerability lookups                                            |
| `GITHUB_TOKEN`              | unset; raises the GitHub rate limit for release lookups                                               |
| `HEARTLINE_OFFLINE`         | unset; `1` never contacts the vulnerability and release data sources                                  |
| `HTTPS_PROXY`, `HTTP_PROXY` | unset; proxy for outbound requests (checks, provider status, software sources, notifiers)             |
| `NO_PROXY`                  | unset; comma-separated hosts that bypass the proxy (`localhost`, `127.0.0.1`, `::1` always do)        |

`AUTH_SECRET` may also be given as `BETTER_AUTH_SECRET`; `site.baseUrl` in the config wins over `BASE_URL`.
Proxy variables are read in either case; `NODE_USE_ENV_PROXY` is not needed. `ignoreTls` checks go through the proxy too, without verifying the target's certificate.
Switches such as `MCP_ENABLED` take `true`/`false`, `1`/`0`, `yes`/`no`, `on`/`off` or `enabled`/`disabled`;
heartline does not start with another value, a `PORT` outside 1–65535 or a `BASE_URL` that is not an
http(s) URL.

Without `NODE_ENV=production` and with a loopback `BASE_URL` (`localhost`, `127.0.0.1`, `[::1]`), heartline
runs for development: without `AUTH_SECRET` it uses a public development secret, and it trusts the Vite dev
server at `http://localhost:5173` for sign-in. Anywhere else it refuses to start without `AUTH_SECRET` or
with an example value that contains `change-me`.

### Changing `AUTH_SECRET`

`AUTH_SECRET` signs sessions and the links in subscriber e-mails, and encrypts the key that signs MCP
tokens. Keep the same value across restarts and upgrades. To change it, for example after a leak, set
the new value on every replica and restart them, at once or one by one. Then:

- everyone is signed out and signs in again;
- links in subscriber e-mails already sent stop working; later e-mails carry new links;
- the MCP signing key is replaced (the log says so), and MCP clients get new access tokens with their
  refresh token;
- API tokens and push URLs keep working.

The container's default config, [`deploy/docker/status.yaml`](../deploy/docker/status.yaml), also reads
`ADMIN_PASSWORD` (required), `ADMIN_EMAIL` (`admin@example.com`), `SITE_TITLE` (`Status`) and `TZ` (`UTC`,
the site's time zone). A `status.yaml` of your own replaces it.

### Serving under a sub-path

Give the path in `BASE_URL`, for example `BASE_URL=https://example.com/status`. The UI, API, sign-in and
assets all live below it, and so do the sign-in cookies, so other apps on the host do not get them. The
reverse proxy may strip the prefix or pass it on, both work:

```caddyfile
handle_path /status/* {
	reverse_proxy heartline:3000
}
```

MCP clients look for OAuth discovery documents at the host root (`/.well-known/oauth-protected-resource/status/mcp`,
`/.well-known/oauth-authorization-server/status/api/auth`), so forward `/.well-known/oauth-*` to heartline as
well, without stripping anything, if you use MCP with OAuth.
