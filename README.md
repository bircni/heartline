<div align="center">

# heartline

**A self-hosted status page for the services you run yourself.**

Uptime graphs, incidents and maintenance for your visitors. Monitors, alerts, software updates and an
MCP server for you. One container, one YAML file.

[![CI](https://github.com/bircni/heartline/actions/workflows/ci.yml/badge.svg)](https://github.com/bircni/heartline/actions/workflows/ci.yml)
[![Container](https://img.shields.io/badge/ghcr.io-bircni%2Fheartline-blue?logo=docker&logoColor=white)](https://github.com/bircni/heartline/pkgs/container/heartline)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

![The heartline overview, signed in: an open incident, uptime graphs of every service and the sidebar](docs/screenshots/overview.png)

</div>

## What you get

**For your visitors**

- 📈 **Uptime at a glance**: a graph per service over 7, 30, 90 days or any date range, with outages in red and degraded time in amber. A timeline view shows one bar per day instead.
- 📣 **Incidents and maintenance**: open incidents on top, a history with every update, scheduled windows, e-mail subscriptions, Atom and RSS feeds and CSV reports.
- 🧩 **On other sites**: a notice widget, a status frame and uptime badges, plus a status API in the common status page format.
- 🎨 **Five colour themes**, dark and light, on desktop and phone.

**For you**

- 🩺 **Pull-based checks**: HTTP, TCP, DNS, TLS certificates, ICMP and exec **plugins** for anything else (backup age, queue length, a scripted login). Your services are never modified. Cron jobs, backups and Alertmanager can **push** instead.
- 🌐 **Third-party services**: follow Atlassian, GitHub, Google Workspace, Slack, Azure or your Microsoft 365 tenant from their own status pages, shown apart from your services and linked to them with `dependsOn`.
- 🛠️ **One sidebar for everything** once you sign in: incidents, monitors, maintenance, notifications, subscribers, API tokens, users and the audit log, next to every service.
- 🔔 **Alerts** to Microsoft Teams, e-mail and webhooks, with recovery notices and reminders.
- 🛡️ **Software inventory**: the running version of every service, the latest release, end of life and known vulnerabilities (OSV.dev, NVD, CISA KEV), scored from none to critical.
- 🔑 **Sign-in** with local accounts or Gitea / any OIDC provider, roles from groups, scoped API tokens.
- 🤖 **MCP server** at `/mcp`: ask your assistant what is down, declare incidents, schedule maintenance.
- 🗄️ **SQLite or Postgres**; with Postgres, run several replicas and one leader runs the checks.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/service.png" alt="A service page: stats, the availability graph with an outage, the incident and the response-time chart"></td>
    <td width="50%"><img src="docs/screenshots/admin.png" alt="The admin area: an open incident with its updates"></td>
  </tr>
  <tr>
    <td align="center">Every service: uptime, response times, incidents</td>
    <td align="center">Incidents with public updates</td>
  </tr>
</table>

## Quick start

```sh
[ -f heartline-secret ] || (umask 077; openssl rand -hex 24 > heartline-secret)   # made once, readable only by you; keep it
docker run -d --name heartline -p 3000:3000 \
  -e BASE_URL=http://localhost:3000 \
  -e AUTH_SECRET="$(cat heartline-secret)" \
  -e ADMIN_PASSWORD=choose-a-long-password \
  -v heartline-data:/data \
  ghcr.io/bircni/heartline:latest
```

To upgrade, remove the container and run the same `docker run` again with the same secret. A new
secret signs everyone out and breaks the links in subscriber e-mails, see
[changing `AUTH_SECRET`](docs/configuration.md#changing-auth_secret).

Open http://localhost:3000. Without a config file heartline monitors itself; sign in at `/login` as
`admin@example.com` (or `ADMIN_EMAIL`) with your `ADMIN_PASSWORD`, see
[`deploy/docker/status.yaml`](deploy/docker/status.yaml).

Then describe your own services in `config/status.yaml` and mount the directory with
`-v "$PWD/config:/config:ro"`. It reloads on every change (a mount of the file alone misses saves from
editors that replace the file):

```yaml
site: { title: Homelab status, timezone: Europe/Berlin }

groups:
  - name: Code
    monitors:
      - { id: gitea, name: Gitea, type: http, url: https://git.example.com/api/healthz }
      - { id: postgres, name: Database, type: tcp, host: db.example.com, port: 5432 }

notifiers:
  - { id: teams, type: teams, webhookUrl: '${TEAMS_WEBHOOK_URL}' }

auth:
  users:
    - { email: you@example.com, name: You, password: '${ADMIN_PASSWORD}', role: admin }
```

[`status.example.yaml`](status.example.yaml) is a longer example; [docs/configuration.md](docs/configuration.md)
and the pages it links describe every option.

### Kubernetes

```sh
kubectl apply -k deploy/kustomize/overlays/sqlite     # one replica, SQLite on a PVC
kubectl apply -k deploy/kustomize/overlays/postgres   # two replicas, DATABASE_URL from the secret
```

Create the `heartline` Secret first ([example](deploy/kustomize/base/secret.example.yaml)). Run more
than one replica only with Postgres; a change made through one replica reaches the others within 15
seconds. One replica runs the checks; if it goes away, another one takes over within about 90
seconds. The base takes client IPs from the ingress controller's `X-Forwarded-For`;
[networkpolicy.example.yaml](deploy/kustomize/base/networkpolicy.example.yaml) lets only the controller
reach the pods. Ping checks as non-root need the pod sysctl `net.ipv4.ping_group_range: "0 2147483647"`.
The container runs as UID 1000 with a read-only root filesystem.

### Connect your assistant

```sh
claude mcp add --transport http status https://status.example.com/mcp
```

The client signs in through heartline (Gitea or a local account) and gets at most your role.

## Documentation

| Topic                                                     | What's inside                                                                       |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [Configuration](docs/configuration.md)                    | `status.yaml`: site, monitors and their check types, notifiers, embedding, env vars |
| [Software versions and vulnerabilities](docs/software.md) | Version probes, release sources, data sources, urgency scoring, privacy             |
| [Subscribers](docs/subscribers.md)                        | E-mail sign-up, double opt-in, what is sent, feeds                                  |
| [Sign-in, roles and MCP](docs/auth.md)                    | Local accounts, Gitea/OIDC with role mapping, MCP tools by scope                    |
| [HTTP API](docs/api.md)                                   | Public, software and admin routes; OpenAPI at `/api/v1/openapi.json`                |
| [Plugins](plugins/README.md)                              | Write a check in any language: exit code, JSON line, arguments                      |
| [Upgrading and backups](docs/upgrading.md)                | Backups, upgrades, rolling back, what changed since 1.0                             |
| [Development and releasing](docs/development.md)          | Local setup, tests, project layout, cutting a release with `pnpm release`           |

## Development

Requires Node 26 and pnpm 12.

```sh
pnpm install
pnpm dev     # API on :3000 + UI on :5173, admin: admin@status.local / change-me-please
pnpm check   # lint, format, typecheck, test and build
```

More in [docs/development.md](docs/development.md).

## License

MIT, see [LICENSE](LICENSE).
