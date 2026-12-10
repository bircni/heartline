# Changelog

All notable changes to this project will be documented in this file.

## [1.2.0] - 2026-12-10

### Bug Fixes

- **server:** Start on a plain-HTTP BASE_URL with MCP turned off
- **server:** Keep audit entries from the same millisecond in order
- **web:** Say on the consent page what the write and admin scopes allow
- **server:** Say why a database migration failed
- **server:** Run SQLite migrations in a transaction
- **server:** Reject an unknown site.timezone
- **server:** Apply YAML merge keys in status.yaml
- **server:** Warn about keys status.yaml does not know
- **monitors:** Keep check intervals and timeouts within bounds
- **server:** Require working rate-limit windows and confirmTtl
- **monitors:** Reject settings the checks cannot run
- **monitors:** Record a check that throws as down
- **server:** Reload status.yaml after the file is replaced
- **server:** Keep the running config when status.yaml turns up empty
- **monitors:** Keep the history of monitors removed from status.yaml
- **server:** Warn about a reminderEvery under a minute
- **server:** Refresh the monitor list on every replica
- **server:** Survive a dropped Postgres connection
- **server:** Free the leader lock soon after the leader's host vanishes
- **server:** Record results for one service one at a time
- **server:** Alert on an outage that follows unknown results
- **maintenance:** Apply edits to the stored window, not a cached copy
- **server:** Alert when a service is still down after maintenance
- **maintenance:** Drop windows whose only service is deleted
- **maintenance:** Reschedule a running window that is moved later
- **server:** Mark trace failures by when maintenance actually ran
- **maintenance:** Refuse recurrence rules that cannot run
- **maintenance:** Repeat recurring windows in the site time zone
- **server:** Alert after maintenance also when an unknown check comes first
- **maintenance:** Keep a window finished early closed when it is edited
- **server:** Keep third-party incidents out of the overall status
- **monitors:** Resolve automatic incidents of paused and deleted services
- **api:** Keep paging numbers and template durations in range
- **server:** Read push bodies sent as JSON with another content type
- **incidents:** Keep postmortem drafts from moving the public update time
- **maintenance:** Stop dating windows in the future in v2 and the feeds
- **monitors:** Keep a monitor in its group when saving it after a rename
- **server:** Keep UI monitors with their group when a config group gets an id
- **monitors:** Resolve automatic incidents after autoIncident is turned off
- **server:** Keep credentials out of the monitor target
- **server:** Show raw check messages to signed-in users only
- **server:** Mask credentials in monitor specs for every role
- **server:** Keep monitor credentials out of the audit log
- **server:** Stop quoting status.yaml in config errors
- **subscribers:** Leave raw check messages out of status e-mails
- **server:** Keep URL credentials out of check error messages
- **server:** Show plugin args to signed-in users only
- **subscribers:** Answer the same to repeated service ids in a sign-up
- **subscribers:** Let sign-ups for the same address at the same time succeed
- **subscribers:** Keep only incidents that exist in a subscriber's list
- **subscribers:** Answer 400 to a confirm request with a malformed body
- **subscribers:** Mask a removed subscriber's address in the audit log
- **subscribers:** Delete unconfirmed sign-ups and old unsubscribed addresses
- **software:** Look up catalog products under the OSV packages that hold their advisories
- **software:** Detect MinIO RELEASE versions and tags with a path prefix
- **software:** Stop ranking vendor and post-release builds below their release
- **software:** Clean pushed and static versions like probed ones
- **software:** Keep spreadsheet formulas in the software CSV export inert
- **software:** Fetch fresh source data on manual refresh and within refreshEvery
- **auth:** Accept any case of Bearer and keep read tokens from revoking others
- **auth:** Keep sign-in and MCP working after AUTH_SECRET changes
- **auth:** Serve only the better-auth routes heartline uses
- **auth:** Stop keeping the IdP's access and refresh tokens
- **auth:** Apply OIDC roles to the linked account, never by e-mail
- **auth:** Apply auth.local and removed providers on reload
- **auth:** Let admins sign a user out everywhere
- **auth:** Make users from status.yaml follow the file
- **monitors:** Stop accepting a fixed push token removed from status.yaml
- **auth:** Bound what open OAuth client registration can store
- **web:** Show where OAuth access goes on the consent page
- **server:** Refuse request bodies over 1 MB
- **auth:** Accept cookie writes only from the status page
- **auth:** Leave sign-in limits to heartline in production
- **server:** Take the client IP from the right of X-Forwarded-For
- **server:** Rate limit IPv6 clients per /64 network
- **server:** Forget old in-memory rate limit windows on every replica
- **server:** Refuse a missing or example AUTH_SECRET outside development
- **server:** Check PORT, BASE_URL and switches in the environment
- **api:** Keep the feeds valid XML with control characters in messages
- **api:** Name the service report after a known service
- **api:** Keep signed-in badges out of shared caches
- **api:** Let embedding sites read X-Next-Cursor and Retry-After
- **api:** Show the Node.js version only to signed-in users
- **api:** Put daily latency points inside their day in the site time zone
- **auth:** Keep the sign-in cookies below the sub-path of BASE_URL

### Build

- **deps:** Bump markdown-it from 14.3.3 to 15.0.3 (#31)
- **deps:** Bump the minor-and-patch group across 1 directory with 23 updates (#33)

### CI

- Pin actions to commit SHAs and push the image from its own job
- Link the upgrade notes from every GitHub release
- Run the server tests on PGlite in Pacific/Auckland as well

### Documentation

- **auth:** List every MCP tool with the scope it needs
- **config:** Document embedding, its open defaults and the software keys
- Add upgrade, backup and rollback notes, with the changes since 1.0
- Keep AUTH_SECRET across upgrades and describe changing it
- List the variables the container's default config reads
- Note what changes for setups upgrading from 1.1

### Features

- Serve heartline under a sub-path of BASE_URL

### Performance

- **maintenance:** Expand recurring windows once, not on every lookup

### Tests

- **server:** Cover raw result and subscriber outbox pruning
- **server:** Require the Postgres tests in CI and cover a clean handover
- **auth:** Make the self-signup test reach the sign-up check
- **api:** Give each incident of the paging test its own millisecond
- **server:** Run the server tests on PGlite with TEST_DB=pglite
- **server:** Cover day boundaries, DST and weekdays in site time zones east and west of UTC
- **server:** Check every route and MCP tool against each role and token scope
- **web:** Cover the URLs the app builds under a sub-path of BASE_URL
- **web:** Run e2e flows on a public and a private site below a BASE_URL sub-path

## [1.1.1] - 2026-11-16

### Bug Fixes

- **web:** Hide the operational label on overview rows (#27)

## [1.1.0] - 2026-11-14

### Bug Fixes

- Add HTTP(S)_PROXY support for outbound requests (#12)
- **web:** Admin and navigation bugs
- **demo:** Seed raw checks for the whole retention period
- **web:** Overview width, labels and titles

### Build

- **deps:** Bump the minor-and-patch group with 7 updates (#25)

### Features

- **monitors:** Follow third-party status pages with provider monitors (#11)
- **web:** Confirm dialogs, toasts, field errors
- **server:** Audit log and rate limiting
- **web:** Site time zone, history paging, system theme
- Groups as entities
- **incidents:** Component impact, templates, postmortems, markdown
- **maintenance:** Lifecycle, updates, detail page
- **monitors:** Push monitors and inbound webhook
- Subscribers and Atom feed
- **api:** Status API v2
- Embed widget and iframe page
- Links, favicon, titles, meta tags
- **web:** Overview layout switches

## [1.0.1] - 2026-11-10

### Bug Fixes

- **docker:** Apply base image security updates and drop the bundled npm from the runtime image (#10)

## [1.0.0] - 2026-11-10

### Bug Fixes

- Show outages when they happened instead of filling the whole day (#6)

### Build

- **deps:** Bump aquasecurity/trivy-action from 0.35.0 to 0.36.0 (#3)

### CI

- Cut releases with pnpm release and publish GitHub releases from tags (#9)

### Features

- **web:** Use full viewport width and keep day tooltips in view
- Redesign web UI with graphite tokens and heart-trace availability (#1)
- Software inventory with vulnerability tracking, API gaps and deploy hardening (#2)
- **nx-cloud:** Set up nx cloud workspace (#7)
- **web:** One shell for status page and admin, availability graph, date ranges and themes (#8)

### Tests

- **web:** Accept the running version shown twice once a release is published
