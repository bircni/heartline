# Upgrading, backups and rollback

## Upgrading

Run a fixed version (`ghcr.io/bircni/heartline:1.1.1`, or `:1.1` for its patch releases) rather than
`latest`, so you upgrade when you choose to. For each upgrade:

1. Read the release notes, and the notes below for every version you upgrade from or across:
   [from 1.1](#upgrading-from-11) and [from 1.0](#upgrading-from-10).
2. Take a [backup](#backups).
3. Start the new version. It migrates the database on start.

Migrations only go forward. Once a newer version has started on a database, an older one refuses to start
on it (`corrupted migrations: previously executed migration … is missing`); the backup is the way back.

With more than one replica, as in the Postgres overlay, the rolling update keeps old pods serving on the
migrated database until new ones are ready. Their requests may fail meanwhile, and an old pod that restarts
stops with that error; both end with the rollout. To avoid the overlap, scale to zero first
(`kubectl scale deploy/heartline --replicas=0`), at the cost of a short downtime.

## Backups

**SQLite.** The database is `status.db` (in `/data` in the container), and while heartline runs, recent
changes are only in `status.db-wal` next to it. A copy of `status.db` alone misses them or does not open.
Stop heartline and copy `status.db` with its `-wal` file, if there is one, or let SQLite write a consistent
copy while heartline runs:

```sh
docker exec heartline rm -f /tmp/heartline-backup.db
docker exec heartline node -e "new (require('node:sqlite').DatabaseSync)('/data/status.db').exec(\"VACUUM INTO '/tmp/heartline-backup.db'\")"
docker exec heartline cat /tmp/heartline-backup.db > heartline-$(date +%F).db
docker exec heartline rm /tmp/heartline-backup.db
```

In Kubernetes, run the same commands with `kubectl exec deploy/heartline --` in place of
`docker exec heartline`. Where the `sqlite3` tool is installed, `sqlite3 status.db ".backup backup.db"`
does the same.

**Postgres.** `pg_dump --format=custom --file=heartline.dump "$DATABASE_URL"`, also while heartline runs.

## Rolling back

1. Stop heartline, every replica.
2. Restore the backup from before the upgrade:
   - SQLite: put the backup in place of `status.db` and delete `status.db-wal` and `status.db-shm`, which
     belong to the newer database.
   - Postgres: restore into an empty database (drop and create it first):
     `pg_restore --no-owner --dbname "$DATABASE_URL" heartline.dump`.
3. Start the version you came from.

Everything recorded since the backup (check results, incidents, changes in the UI) is lost.

With Docker and the volume from the README, step 2 for SQLite can run in a throwaway container:

```sh
docker stop heartline
docker run --rm -v heartline-data:/data -v "$PWD:/backup:ro" --entrypoint sh ghcr.io/bircni/heartline:1.1.1 \
  -c 'rm -f /data/status.db-wal /data/status.db-shm && cp /backup/heartline-2026-12-01.db /data/status.db'
```

In Kubernetes the SQLite overlay keeps the database on the `heartline-data` claim. With heartline scaled
to zero, a pod that mounts the claim does step 2; then deploy the version you came from:

```sh
kubectl scale deploy/heartline --replicas=0
kubectl apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata: { name: heartline-restore }
spec:
  securityContext: { runAsNonRoot: true, runAsUser: 1000, fsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: restore
      image: ghcr.io/bircni/heartline:1.1.1
      command: [sleep, '600']
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: [ALL] } }
      volumeMounts: [{ name: data, mountPath: /data }]
  volumes: [{ name: data, persistentVolumeClaim: { claimName: heartline-data } }]
EOF
kubectl wait --for=condition=Ready pod/heartline-restore
kubectl exec heartline-restore -- rm -f /data/status.db-wal /data/status.db-shm
kubectl cp heartline-2026-12-01.db heartline-restore:/data/status.db
kubectl delete pod heartline-restore
```

## Upgrading from 1.1

1.2 refuses some settings that 1.1 accepted, and some things behave differently with an unchanged
`status.yaml` and database:

- **The environment is checked at start.** heartline does not start without `AUTH_SECRET` or with an
  example value that contains `change-me`, such as the one in `secret.example.yaml`; only a loopback
  `BASE_URL` without `NODE_ENV=production` still runs on the development secret. Set 32 or more random
  characters (`openssl rand -hex 24`); a new secret signs everyone out, see
  [changing `AUTH_SECRET`](configuration.md#changing-auth_secret). A `PORT` outside 1–65535, a `BASE_URL`
  that is not an http(s) URL, and a switch such as `MCP_ENABLED` set to anything but `true`/`false`,
  `1`/`0`, `yes`/`no`, `on`/`off` or `enabled`/`disabled` also stop it.
- **`status.yaml` is checked more strictly.** heartline does not start with a config that has one of these,
  and a reload keeps the running config and logs why (monitors added under _Monitors_ keep loading):
  - a `site.timezone` that is not an IANA name such as `Europe/Berlin`;
  - a monitor `interval` under `1s`, or a `timeout` under `100ms` or over `24d`. A number without a unit is
    milliseconds, so `interval: 60` meant 60 ms; write `60s`;
  - an invalid `expect.bodyRegex`, an empty `expect.status`, a DNS `server` that is not an IP address, or a
    `host` that starts with `-`;
  - a rate limit `window` under `1s`, or a `subscribers.confirmTtl` under `1m`.
- **YAML merge keys work.** 1.1 ignored `<<: *defaults`, so monitors that use one ran without the shared
  settings: on the default `interval`, say, and alerting every channel instead of a shared `notify` list.
  They now get them.
- **Users in `auth.users` follow the file.** Removing a user from `auth.users` deletes it, with its sessions,
  API tokens and MCP connections, unless no admin would be left. A new password there signs the user out,
  and _Users_ no longer changes or deletes these users. See [sign-in and roles](auth.md#sign-in-and-roles).
- **Single sign-on no longer takes over existing users.** When a user with the same e-mail address exists
  and has not signed in with that provider before, the sign-in is refused. Users who signed in with it
  before keep working.
- **`trustProxy` reads `X-Forwarded-For` from the right.** `true` trusts one proxy and takes the last entry.
  With a CDN or another proxy that adds an entry in front of the ingress, set the number of such proxies
  (`2` for a CDN in front of an ingress), or visitors share the CDN's addresses for rate limits and in the
  audit log; see [rate limits](configuration.md#rate-limits). IPv6 clients are limited per /64 network.
- **Push monitors.** A body that starts with `{` is read as JSON whatever its content type, and one that is
  not valid JSON answers `400` instead of counting as up. Removing a fixed `token` from `status.yaml` stops
  its URL from working; _New URL_ gives the monitor a new one. Request bodies over 1 MB answer `413`.
- **Less is shown about monitors.** Targets leave out the user info, query and fragment of URLs and plugin
  args named like credentials. Anonymous visitors no longer see check messages, other plugin args or the
  Node.js version. Automatic incidents and subscriber e-mails name a likely upstream cause instead of
  quoting the check message. The admin API masks credentials in monitor specs for every role; a masked
  value sent back keeps the stored one.
- **Recurring maintenance runs in the site's time zone.** Outside UTC, existing windows keep the local time
  and day of their first start, which can move later occurrences by an hour or a day; see
  [maintenance](configuration.md#maintenance). A rule that starts more than 24 times a day or never occurs
  is refused, and a stored one is ignored, with a warning in the log, until the window is edited. A service
  still down or degraded when a window ends now alerts.
- **Subscriber cleanup.** Sign-ups never confirmed are deleted a week after their link expired, and
  unsubscribed addresses 30 days after they unsubscribed, existing ones included.
- **`/api/auth` serves only what heartline uses**; other better-auth routes answer `404`. Changes a browser
  makes with the session are only accepted from the status page itself; tools on other sites need an
  [API token](api.md). MCP clients that nobody allowed within a day are deleted.
- **Rolling back to 1.1 needs the [backup](#backups) too.** 1.1 would show and check again the monitors
  that 1.2 hides once they leave `status.yaml`.

## Upgrading from 1.0

Some things behave differently in 1.1 with an unchanged `status.yaml` and database:

- **Group ids.** Groups get an id from their name (`Core services` → `core-services`). Two groups whose
  names give the same id, because they differ only in case or punctuation or have no Latin letters or
  digits, stop heartline from starting (`two groups share the id …`). Give one of them its own `id`.
- **Open incidents set the status of their services.** A service named in an open incident shows the
  incident's status (major: down, partial: partial outage, degraded: degraded) instead of its checks' and
  of maintenance. Resolve old incidents that are no longer true before upgrading.
- **Rate limits are on** (`rateLimit`). Behind a reverse proxy or ingress every visitor has the proxy's
  address, so all anonymous visitors share 300 reads a minute per replica, and all sign-ins 10 a minute.
  Set `rateLimit.trustProxy: true` when the proxy sets `X-Forwarded-For`.
- **E-mail subscriptions are on** (`subscribers.enabled`) when there is an `email` notifier: visitors can
  sign up, and their e-mails go out through that notifier's mail server and `from` address. Set
  `subscribers.enabled: false`, or name another notifier in `subscribers.email.notifier`.
- **Maintenance is announced.** Every channel hears about maintenance windows: when one is scheduled, a
  reminder an hour before, the start, the end and updates, for each occurrence of a recurring window too.
  `notifications.maintenance: false` turns that off, `maintenance.reminderBefore: 0` only the reminder.
- **Other sites can embed the status page.** In 1.0 no page could be framed. Now any site may frame
  `/embed` and load the widget, badges and public read API; see [embedding](configuration.md#embedding).
  Restrict it with `embed.frameAncestors` or turn it off with `embed.enabled: false`.
- **No way back to 1.0** but a [backup](#backups) taken before the upgrade.
