# dsh-auto-update

Updates installed DSH plugins **automatically at Host startup**: it asks the
plugin market which packages have a newer release compatible with this DSH,
then installs them one operation at a time. This is the piece DSH does not ship
on its own — the market checks in the background and shows a badge, but never
installs anything by itself.

- Runs once per start, ~25 s after boot (configurable), so the market has its
  routes up and its own interrupted-update repair has finished.
- Uses the market's public **Update API v1** (`/dsh-market/api/v1`), which owns
  the actual package operation: pnpm through the Desktop shell, a recovery
  point, on-disk version verification and the hot refresh afterwards.
- Never edits `package.json` itself and never drives pnpm: without the market
  (or on a host without the update API) it stays inert and says so in the log.
- Version policy: `patch`, `minor` (default) or `any`. Git-pinned and `link:`
  bundles are left to the market's own page.
- At most `maxPerStart` packages per start. `minIntervalMinutes` (default `0`,
  i.e. a check on every start) can throttle that: the last run is recorded in
  `$DSH_HOME/auto-update/state.json`, so a crash, an in-app reload or a run that
  found nothing cannot turn it into an update loop.
- `dshmarket` itself goes last: it is the process performing the other updates.
- While **any agent is running a turn** the market refuses to swap plugin files
  in place. The plugin then waits for a quiet moment — no running agent and no
  other package operation — and retries, up to `quietWaitMinutes`. Anything left
  at that deadline is reported as `deferred` and retried at the next start.
  `quietWaitMinutes: 0` makes the plugin update only a host that is quiet at the
  moment it runs.
- `/auto-update` runs a check on demand. `/auto-update dry` shows what it would
  install. The same run is available over the local route
  `POST /api/auto-update/run` with `{ "dryRun": true }`.

## Install

It needs `dshmarket` in the same profile: the market is what actually installs
packages, and without it this plugin stays inert and says so.

From the Plugins page, **Install bundle**:

```
github:maxisoft-git/dsh-auto-update
```

or from a local checkout, with an absolute path:

```sh
plugin_manager install_bundle "/path/to/dsh-auto-update"
```

A fresh install arms itself right away. Editing the plugin's own code is the one
case that needs a full DSH restart, because the Host caches the module.

## What it reports

Every step is logged with the `[auto-update]` prefix in the Host log, and the
last run is kept as JSON:

```sh
curl -s http://127.0.0.1:<port>/api/auto-update/status
```

```json
{
  "schema": "dsh-auto-update/status/v1",
  "running": false,
  "config": { "enabled": true, "dryRun": false, "policy": "minor" },
  "state": {
    "version": 1,
    "last": {
      "trigger": "startup",
      "status": "succeeded",
      "checked": 24,
      "planned": [{ "packageName": "dsh-design-studio", "installedVersion": "2.2.0", "latestVersion": "2.3.0" }],
      "results": [{ "packageName": "dsh-design-studio", "state": "succeeded", "beforeVersion": "2.2.0", "installedVersion": "2.3.0", "refreshRequired": true }]
    }
  }
}
```

`status` is one of `succeeded`, `partial`, `failed`, `nothing-to-do`,
`dry-run`, `skipped` (no market, disabled at the time of the check, a host
without the update API, or nothing installable because everything was deferred).
A single result can also be `deferred`: an agent was mid-turn, the market was
busy, or the release is still held — the next start tries again. A failed operation records the market's failure code
(`BUILD_BLOCKED`, `RESOLVED_VERSION_MISMATCH`, `OPERATION_BUSY`, …) and the
reason, and the next start tries again.

## Configuration

The bundle's `cordis.patch.yml` carries the defaults. To change them, replace
this row's `config` in the profile patch (`~/.dsh/profiles/<profile>/cordis.patch.yml`):

```yaml
- id: auto-update
  config:
    policy: any
    exclude: [dsh-opencode-ai]
    delayMs: 45000
    maxPerStart: 5
```

| key | default | meaning |
|---|---|---|
| `enabled` | `true` | `false` makes the plugin a no-op |
| `dryRun` | `false` | only report what would be installed |
| `delayMs` | `25000` | wait after boot before the check |
| `policy` | `minor` | `patch` \| `minor` \| `any` |
| `include` | `[]` | empty means every installed npm plugin |
| `exclude` | `[]` | package names to never touch |
| `maxPerStart` | `10` | upper bound per run |
| `minIntervalMinutes` | `0` | skip a start when the last finished run is newer than this (`0` = check every start) |
| `checkTimeoutMs` | `60000` | one market read/write request |
| `operationTimeoutMs` | `300000` | one install operation |
| `pollIntervalMs` | `1500` | operation polling |
| `busyRetryMs` / `busyRetries` | `10000` / `3` | wait for a momentarily busy market |
| `quietWaitMinutes` | `30` | how long one run waits for a quiet moment; `0` disables the wait |
| `quietPollSeconds` | `20` | how often the market is asked whether it is quiet |

## Limits

- Needs the **plugin market** (`dshmarket`) in the same profile; it exposes the
  update API. On a profile without it the plugin logs one line and stops.
- A run that ends with nothing installed (`skipped`) does not count as a
  completed pass, so the next start may try again immediately.
- The market performs the install, so every rule it enforces still applies:
  build-script approval (`BUILD_BLOCKED` needs one manual install with the
  approved package list), refusals for packages carrying plugin management, and
  version-verification rollbacks.
- Restart is owned by the host. On Desktop the market reports `refreshRequired`
  and reloads the affected plugins; when it reports `restartRequired`, the next
  start of DSH is what applies the change.
- The status file is the only durable state; delete it to make the next start
  run regardless of `minIntervalMinutes`.
