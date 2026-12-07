# HTTP API

The full description is served by the instance: `GET /api/v1/openapi.json` (OpenAPI 3.1) and
`/api/docs`. Timestamps are Unix milliseconds. Admin routes take the browser session or
`Authorization: Bearer hl_…` with an API token whose scopes are `read` ⊂ `write` ⊂ `admin`. Changes a
browser makes with the session are only accepted from the status page itself (an `Origin` of `BASE_URL`).

Links in subscriber e-mails use `POST /api/v1/subscribers/confirm`, `GET|PATCH|DELETE /api/v1/subscribers/me`
(header `X-Subscriber-Token`), `POST /api/v1/subscribers/unsubscribe?t=` and `POST /api/v1/subscribers/manage-link`.

Push monitors report to `GET|POST /api/v1/push/:token` (no sign-in, also on private sites); see
[push monitors](configuration.md#push-monitors).

`/api/auth/…` serves sign-in, sign-out, the session and the OAuth 2.1 provider for MCP (authorize, token,
register, revoke, introspect, userinfo, end-session, jwks and the discovery documents under
`/api/auth/.well-known/`). Other better-auth routes, such as profile or password changes and OAuth client
management, are not served and answer `404`.

Public (or for any signed-in user when `site.public: false`):

- `GET /api/v1/site`, `GET /api/v1/me`, `GET /api/v1/version` (the Node.js version only when signed in)
- `GET /api/v1/overview?days=90`, `GET /api/v1/services/:id?days=30`; add `&to=YYYY-MM-DD` to end the
  range on an earlier day (site time zone). For anonymous visitors check messages are `null` and a plugin
  target is the plugin's name only.
- `GET /api/v1/incidents?limit=50` (1 to 200) with optional `state=open|resolved`, `q` (title text),
  `impact`, `service`; a full page sends `X-Next-Cursor`, pass it as `before` for the next one.
  `GET /api/v1/incidents/:id`, `GET /api/v1/maintenance?state=active|upcoming|past`,
  `GET /api/v1/maintenance/:id`
- `GET /api/v1/report.csv?days=90`, `GET /api/v1/services/:id/report.csv` (both also take `to`)
- `GET /api/v1/badge/:id.svg` (uptime over `?days=30`, `?kind=version` for a version badge),
  `GET /api/v1/incidents.atom`, `GET /api/v1/incidents.rss` (incidents and maintenance)
- `POST /api/v1/subscribers` (e-mail sign-up, see [subscribers](subscribers.md))

Other websites may read site, overview, services, incidents, maintenance, badges, feeds and the status API v2
(`Access-Control-Allow-Origin: *`, no cookies) unless `embed.enabled` is false; see
[embedding](configuration.md#embedding).

Status API v2 (same gate as the public routes): `GET /api/v2/summary.json`, `status.json`,
`components.json`, `incidents.json`, `incidents/unresolved.json`, `scheduled-maintenances.json`,
`scheduled-maintenances/upcoming.json`, `scheduled-maintenances/active.json`. They use the common status
page JSON format, so status widgets, aggregators and other status pages that read it read this one too:

| v2 format                                                                     | heartline                                                                                  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| component                                                                     | your own service (not third-party ones); groups are `group.<id>` with `components`         |
| `degraded_performance`, `partial_outage`, `major_outage`, `under_maintenance` | degraded, partial outage, down, maintenance (as the status page shows them)                |
| impact `none`, `minor`, `major`, `critical`                                   | impact none, degraded, partial, major                                                      |
| `postmortem` status                                                           | resolved with a published postmortem                                                       |
| scheduled maintenance                                                         | maintenance window; a recurring one shows its current or next occurrence as `<id>.<start>` |

Services without a result yet and paused services are left out. Responses are cached for 10 seconds.

Software inventory (`read` scope; anonymous visitors only with `site.showVersions`, and never the
vulnerabilities): `GET /api/v1/software`, `GET /api/v1/services/:id/software`,
`GET /api/v1/software/report.csv`.

Admin (`/api/v1/admin/…`):

| Route                                                                                                                              | Scope |
| ---------------------------------------------------------------------------------------------------------------------------------- | ----- |
| `GET groups`; `POST groups`, `PUT groups/:id`, `DELETE groups/:id`, `PUT groups/order` need admin                                  | read  |
| `GET monitors`, `GET monitors/:id`, `GET plugins`, `GET notifiers`, `GET software/catalog`, `GET tokens`                           | read  |
| `POST monitors/:id/run`, `POST monitors/:id/pause`, `POST monitors/:id/software/refresh`, `POST software/refresh`                  | write |
| `POST incidents`, `PATCH incidents/:id`, `POST incidents/:id/updates`                                                              | write |
| `GET incidents/:id` (with draft postmortem), `PUT incidents/:id/postmortem`, `DELETE incidents/:id/postmortem`                     | write |
| `GET templates?kind=`, `POST templates`, `PUT templates/:id`, `DELETE templates/:id` (`GET` needs read)                            | write |
| `POST maintenance`, `PUT maintenance/:id`, `DELETE maintenance/:id`, `POST maintenance/:id/updates`                                | write |
| `POST tokens`, `DELETE tokens/:id` (own; a token below admin only itself; `GET tokens?all=true` needs admin)                       | read  |
| `POST monitors`, `PUT monitors/:id`, `DELETE monitors/:id`, `POST plugins/test`, `POST notifiers/:id/test`, `DELETE incidents/:id` | admin |
| `POST monitors/:id/push-token` (new push URL)                                                                                      | admin |
| `GET users`, `POST users`, `PATCH users/:id`, `DELETE users/:id`, `POST users/:id/sign-out` (sessions, tokens, MCP)                | admin |
| `GET subscribers`, `DELETE subscribers/:id`                                                                                        | admin |
| `GET audit?limit&before&entityType&entityId&actor` (newest first; page with `before` = the last `at`)                              | admin |

Monitor bodies are `{ groupId, spec }` or `{ group, spec }`, where `group` is a group id or name (the exact
name first, then one in another letter case) and a new name creates the group.

Specs come back with their secrets masked as `••••••••`, for every role: the push token, the m365 client
secret, headers, plugin args and other values named like credentials (`token`, `secret`, `pass`, `auth`,
`key`, `signature`, `cookie`), request bodies that mention one, and URL passwords and such query parameters
(also in the fragment, and Azure Functions' `code`). A value sent back exactly as shown keeps the stored
secret; an edited masked URL or a mask with nothing stored behind it (as in a new monitor copied from
another) is refused, so enter the secret again.

Validation errors answer `400` with `{ error, issues: [{ path, message }] }`, one issue per field. Anonymous
reads and sign-in attempts are rate limited and answer `429` with `Retry-After` (see `rateLimit` in the
[configuration](configuration.md#rate-limits)).
Request bodies over 1 MB answer `413`.

Health: `/healthz`, `/readyz`.
