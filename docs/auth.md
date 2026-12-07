# Sign-in, roles and MCP

## Sign-in and roles

Roles: **viewer** (read), **editor** (incidents, postmortems, maintenance, templates, run and pause checks),
**admin** (monitors, groups, push URLs, users, subscribers, the audit log, deleting incidents, notifier and plugin
tests).

Users in `auth.users` follow the file on every start and reload: their role and password come from it, a
new password signs them out, and removing one from the file deletes the user with their sessions, API
tokens and MCP connections. When that would leave no admin, as when `users` slipped out of `auth`, the
removed users are kept instead and managed under _Users_ from then on; the log and the audit log say so.
Under _Users_ they are read-only, like monitors from the file. The role of single sign-on users follows
their groups, so it cannot be changed there either; for a user that is also in `auth.users`, the file wins.

```yaml
auth:
  local: true
  users:
    - { email: admin@example.com, name: Admin, password: '${ADMIN_PASSWORD}', role: admin }
  oidc:
    - id: gitea
      name: Gitea
      discoveryUrl: https://git.example.com/.well-known/openid-configuration
      clientId: ${GITEA_CLIENT_ID}
      clientSecret: ${GITEA_CLIENT_SECRET}
      scopes: [openid, profile, email, groups]
      roles: { 'homelab:owners': admin, 'homelab:ops': editor } # Gitea sends org and org:team
      defaultRole: none # none = deny everyone else
```

To set this up in Gitea, go to _Site administration → Applications_ (or a user or org) and create an
OAuth2 application with the redirect URI `https://status.example.com/api/auth/callback/gitea`.
Roles are re-evaluated on every sign-in. Role mappings, `auth.local` and removing a provider follow config
reloads; adding a provider or changing its `discoveryUrl`, `clientId`, `clientSecret` or `scopes` needs a
restart, which the log and the audit log point out.
heartline only reads who signed in; it does not keep the provider's access or refresh tokens.

Single sign-on never takes over an existing user. When a user with the same e-mail address already exists
(from `auth.users` or added under _Users_) and has not signed in with that provider before, the sign-in is
refused, whatever the provider says about the address. Users linked earlier keep working. To move such a
user to single sign-on, delete it first: remove it from `auth.users`, which deletes it, or delete it under
_Users_ if it was added there. The last admin is kept either way, so add a second admin before moving it.

## Revoking access

_Sign out everywhere_ under _Users_ ends a user's sessions and revokes their API tokens and MCP connections;
they can sign in again. Deleting a user does the same and removes the user. Sessions last 14 days and are
renewed while in use, and API tokens and MCP connections do not depend on a session, so use one of the two
when someone leaves or a device is lost. MCP clients keep an access token they already have until it
expires, at most an hour.

Single sign-on users are checked only when they sign in. Removing someone from the mapped groups refuses
their next sign-in and signs them out everywhere then, but it does not reach heartline before that: to cut
them off at once, delete them or sign them out everywhere.

## MCP

```sh
claude mcp add --transport http status https://status.example.com/mcp
```

The client registers itself, opens the browser to sign in (Gitea or local), and asks for consent. Access
is the lower of your role and the granted scopes (`status:read`, `status:write`, `status:admin`).
Registration is open to anyone, so a client that nobody allowed within a day is removed again, and client
names are at most 100 characters. A client picks its own name; the consent page also shows where the
access goes, an app on your computer or a website's host. Allow a website only if you are connecting an
app on it.
Headless clients send `Authorization: Bearer hl_…` with an API token from the admin area.

MCP authorization requires HTTPS, so MCP is only available when `BASE_URL` is `https://…` (or a
`localhost` / `127.0.0.1` URL for development). On a plain-HTTP `BASE_URL`, heartline starts with MCP off and
logs a warning; `/mcp` answers 404. Set `MCP_ENABLED=false` to turn it off on purpose.

| Tool                                                                                                                             | Needs |
| -------------------------------------------------------------------------------------------------------------------------------- | ----- |
| `list_services`, `get_service`, `uptime_report`, `list_groups`, `list_monitors`                                                  | read  |
| `list_incidents`, `get_incident`, `list_maintenance`, `list_templates`                                                           | read  |
| `list_plugins`, `list_notifiers`, `software_inventory`, `get_vulnerabilities`; resources `status://summary`, `status://software` | read  |
| `create_incident`, `update_incident`, `edit_incident`, `set_postmortem`, `save_template`, `delete_template`                      | write |
| `schedule_maintenance`, `update_maintenance`, `add_maintenance_update`, `delete_maintenance`                                     | write |
| `run_check`, `set_paused`, `refresh_software`                                                                                    | write |
| `create_monitor`, `update_monitor`, `delete_monitor`, `rotate_push_token`, `save_group`, `delete_group`                          | admin |
| `delete_incident`, `list_subscribers`, `remove_subscriber`, `list_audit_log`, `test_plugin`, `test_notifier`                     | admin |

`status:admin` can read every subscriber's e-mail address (`list_subscribers`) and the audit log; grant it only to
clients that need it.
