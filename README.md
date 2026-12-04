# pgmig

**Near-zero-downtime Postgres-to-Postgres migration** via native logical replication. Move data
between two databases while the source stays online. Only the final cutover (seconds to minutes)
requires stopping writes.

Works for any PG15+ -> PG15+ pair: Supabase to Supabase (cross-region, same-region tier change,
project split), self-hosted to Supabase, or self-hosted to self-hosted.

---

Write-up: https://erfi.dev/reference/pgmig-logical-replication-migrator/ - what pgmig replicates, the cutover gates, and the rehearsal lab, with links to the two end-to-end runs.

## Which path should I use?

pgmig has **three separate workflows**. Your goal determines which one to follow.

| If you want to... | Use this path | Commands (in order) |
|---|---|---|
| **Move data between two databases** with minimal downtime (cross-region move, project split, self-hosted to Supabase) | **A -- Migration** | `doctor -> bootstrap -> replicate -> watch -> reconcile -> cutover -> verify -> teardown` |
| **Practice a migration** or test the pipeline on throwaway projects | **B -- Sandbox / Rehearsal** | `sandbox up -> doctor -> bootstrap -> replicate -> watch -> reconcile -> cutover -> sandbox down` |
| **Rehearse a Postgres major-version upgrade** (e.g. PG 15 to 17 using `pg_upgrade`) | **C -- Upgrade rehearsal** | `upgrade doctor -> upgrade capture -> upgrade lab -> upgrade verify` |

**Path A** streams row data via logical replication while the source stays online. You stop writes
only for the final cutover (seconds to minutes). This is the main use case.

**Path B** creates temporary Supabase projects, seeds data, runs the full pipeline, then deletes
everything. Use it to learn the tool without risk.

**Path C** audits your database for upgrade blockers, dumps a copy, times a real `pg_upgrade` in
Docker, and proves the upgraded copy is data-identical. No database migration -- just rehearsal.

> **Migrating from MySQL or SQL Server to Postgres?** See [`docs/HETEROGENEOUS.md`](docs/HETEROGENEOUS.md)
> and [`docs/GUIDED-MIGRATION.md`](docs/GUIDED-MIGRATION.md). Those use a different engine (Debezium
> CDC) and need schema translation. The rest of this README covers the Postgres -> Postgres path.

---

## Prerequisites

Install these **before** you start. Each has a check command to verify it is ready.

### 1. Bun (runs the CLI)

```bash
bun --version
```

**Expected:** `1.3.x` or higher.

If you don't have Bun: `curl -fsSL https://bun.sh/install | bash`

### 2. Docker (for sandbox, upgrade lab, and rehearsal tests)

```bash
docker --version
docker compose version
```

**Expected:** Docker `24.x` or higher, compose `v2.x` or higher.

### 3. Postgres client tools (pg_dump, psql)

```bash
pg_dump --version
psql --version
```

**Expected:** `15.x` or higher. The local major version must be >= the source server's major
version. If the local version is older, you will get a `GSSAPI negotiation error` when `bootstrap`
tries to dump the schema.

**If you see that error:** Install a newer postgres client. On macOS:
`brew install postgresql@17`. On Debian/Ubuntu: `apt install postgresql-client-17`.

### 4. Network reachability (the IPv6 trap)

Logical replication needs a **direct connection** to the database host, NOT the connection pooler.
The direct host (`db.<ref>.supabase.co:5432`) is **IPv6-only** unless the project has the
[IPv4 add-on](https://supabase.com/docs/guides/platform/ipv4-address).

```bash
# Test if your machine can reach the direct host (replace <ref> with your project ref)
ping -c 1 db.<your-project-ref>.supabase.co
```

**If this fails**, your machine has no IPv6 route to the direct host. You have three options:

- **Option A (recommended):** Run pgmig from an IPv6-capable host -- a small VM in the
  target region. Clone the repo there, `bun install`, and run the commands.
- **Option B (small cost, ~$6/mo):** Enable the IPv4 add-on on the source project. The
  direct host then resolves to IPv4.
- **Option C (last resort):** Keep `SOURCE_DB_URL` on the pooler for admin queries and set
  `SOURCE_REPLICATION_URL` to the source direct host. The pooler does NOT carry WAL --
  replication still goes direct. The `doctor` command validates this split.

### 5. Supabase Access Token (optional -- for Supabase-specific commands)

Only needed if you use `provision`, `config-sync`, `sandbox`, `functions`, or `storage`.

```bash
echo $SUPABASE_ACCESS_TOKEN
```

**Expected:** `sbp_<long string>`. Find it at:
[Supabase Dashboard -> Account -> Access Tokens](https://supabase.com/dashboard/account/tokens)
Create one with scope `All` (or at minimum `Projects: read/write` and `Orgs: read`).

---

## Setup

### Clone and install

```bash
git clone https://github.com/erfianugrah/pgmig.git
cd pgmig
bun install
```

### Compiled binary (optional - no Bun needed at runtime)

```bash
bun run build              # -> ./pgmig (standalone, embeds the Bun runtime; gitignored)
mv pgmig ~/.local/bin/   # or anywhere on your PATH
pgmig doctor             # same UX as `bun start doctor`
```

Rebuild after code changes. Tagged releases (`v*`) also publish prebuilt
linux/darwin x64+arm64 binaries via `.forgejo/workflows/release.yml`.

### Environment variables

Copy the example env file and fill in your values. **Every value is a secret -- never commit it.**

```bash
cp .env.example .env
```

The env file is authoritative over your shell environment. If you have a conflicting variable
already exported, pgmig warns you. Use `--no-env-file` to skip the env file entirely.

All commands accept these global options:

| Option | Default | Description |
|---|---|---|
| `-c, --config <path>` | `migrate.config.yaml` | Path to the config file |
| `--env-file <path>` | `.env` if present | Secrets file to load (authoritative over inherited env) |
| `--no-env-file` | off | Skip loading any env file; use inherited environment as-is |
| `--log-file <path>` | `logs/pgmig-<command>-<timestamp>.log` | Mirror all logs to this file (survives terminal/SSH loss) |
| `--no-log-file` | off | Disable the log file (terminal only) |

| Variable | Where to find it (Supabase Dashboard) | Required for | Example |
|---|---|---|---|
| `SOURCE_DB_URL` | Project Settings -> Database -> Connection string -> URI (use the **direct** host, not pooler) | Everything | `postgresql://postgres:password@db.<ref>.supabase.co:5432/postgres` |
| `TARGET_DB_URL` | Same as above, for the target project | Everything | `postgresql://postgres:password@db.<ref>.supabase.co:5432/postgres` |
| `SOURCE_REPLICATION_URL` | Same as SOURCE_DB_URL but always the **direct** host | Only if you use the pooler split (Option C above) | `postgresql://postgres:password@db.<ref>.supabase.co:5432/postgres` |
| `SUPABASE_ACCESS_TOKEN` | [Account -> Access Tokens](https://supabase.com/dashboard/account/tokens) | `provision`, `config-sync`, `sandbox`, `functions`, `storage` | `sbp_abc123...` |

**Leave empty (unset) any variable you don't need.** Empty string means "not used."

### Config file

```bash
cp migrate.config.example.yaml migrate.config.yaml
# Edit migrate.config.yaml with your project refs and table list
```

Here is an annotated example:

```yaml
# migrate.config.yaml -- list the tables you want to replicate
source:
  ref: abcdefghijklmnopqrst   # your source Supabase project ref (from the dashboard URL)
  host: db.abcdefghijklmnopqrst.supabase.co  # direct host, not pooler
tables:
  - public.users              # schema.table -- one per line
  - public.orders
  - public.order_items

# Optional: change default names
# replication:
#   publication: pgmig_pub
#   slot: pgmig_slot
#   subscription: pgmig_sub
#   copyData: true            # default. false is refused by `replicate` unless you pass
#                             # --confirm-target-aligned (see Step 2: a clone of a live source loses commits)

# Optional: only if you want to copy non-database config
# configSync:
#   secrets: true             # copy SMTP/OAuth/SMS secrets (default: false)
#   projectSecrets: true      # copy Edge Function env vars (default: false)

# Optional: billable infra to match
# provision:
#   compute: micro            # target compute size
#   disk: 16                  # target disk size in GB
```

---

## Quick Start A -- Near-zero-downtime migration

This walks you through the full pipeline. Run each command in order. Read the output before
proceeding to the next step. All commands use `bun start <command>`.

### Step 0: Readiness check (read-only)

```bash
bun start doctor --source-only
```

**What it does:** Checks the source database for readiness: connection shape (pooler vs direct),
WAL level, replica identity, extension versions, cross-schema foreign keys, and any custom
Postgres config that won't be replicated. It also reads the source's `max_slot_wal_keep_size`
and the watchdog limit it implies (75% of the cap unless `watchdog.maxRetainedWalMb` is set; see
"Slot retention cap vs the watchdog" under Step 3), and on PG18+ `idle_replication_slot_timeout`, and sizes the source's lock table against the app-schema tables `bootstrap`'s `pg_dump` will lock
(one `ACCESS SHARE` lock per table, all held until the dump's single transaction ends; past capacity
the dump fails with `out of shared memory`, SQLSTATE 53200). Pass `--all-schemas` to `doctor` when you
will run `bootstrap --all-schemas`: the managed Supabase schemas (about a hundred tables on a Supabase
source) are then in the count, and in the target-side checks below. Without `--source-only` and with a
reachable target it also compares source and target: the target's lock-table capacity against the
number of relations the schema load creates, default locale and the collations behind indexed
columns, the C library (glibc vs musl: a musl target such as `postgres:*-alpine` reports
`en_US.utf8` but sorts text by codepoint), and CPU architecture. Exit code 0 = pass, 1 = fail.

**Expected output (pass):**
```
✓ SOURCE wal_level = logical
✓ SOURCE has replica identity
✓ Doctor pass: READY (with warnings)
```

**Expected output (fail):**
```
✗ SOURCE wal_level = replica (needs logical)
✗ NOT READY -- fix the issues above, then re-run
```

**If you see NOT READY:** Fix the reported issues and re-run `doctor` before continuing.

### Step 1: Load schema, roles, and extensions onto the target

```bash
# Preview what will be done (read-only)
bun start bootstrap
```

**What it does:** Shows a preview of the extensions, roles, and schema that will be created on
the target. No changes are made yet.

```bash
# Apply the changes (this mutates the target)
bun start bootstrap --confirm
```

**What it does:** Enables missing extensions on the target, restores database roles (without
passwords -- passwords must be set manually), and restores the schema. For Supabase sources, it
automatically excludes the ~27 managed schemas (`auth`, `storage`, `extensions`, etc.) that
already exist on every Supabase project.

**If you use Supabase Auth** (or have tables with a foreign key into `auth.users`), the auth
rows move at cutover, not here: Auth keeps writing them on the source until the write stop,
and the copy does not need them (the target skips FK checks on replicated rows). `cutover
--with-auth-data` (Step 6) reloads them. `bootstrap --with-auth-data` copies a snapshot now,
which only helps if you want to test sign-ins against the target before cutover.

### Step 2: Stand up replication

```bash
bun start replicate
```

**What it does:** Creates a publication (what to replicate) on the source, a replication slot
(where to read WAL from) on the source, and a subscription (where to apply the data) on the
target. This starts the initial copy of all existing data.

**`replication.copyData` (default `true`).** `true` has the subscription copy a consistent
snapshot and then stream from the slot's position. `false` copies nothing and streams from
the slot that `replicate` creates when it runs, so a target that was cloned, restored or
dumped from a source that kept taking writes never gets the commits between its load and the
slot; `replicate` and `watch` show no error, only `reconcile` does. `replicate` therefore
refuses `copyData: false` before creating anything unless you pass `--confirm-target-aligned`,
which asserts the target already equals the source and no commit lands before the slot exists.
The one case where that holds is the drained reverse replication in RUNBOOK section 12.
`doctor` warns when the config has `copyData: false`.

### Step 3: Watch the initial sync

```bash
bun start watch
```

**What it does:** Polls the replication status every few seconds and prints one line per poll:
- How many tables are ready, and how many are still in `init`, `copy` or `synced` state
- The WAL size being retained by the replication slot (the watchdog aborts if it passes its
  limit, see "Slot retention cap vs the watchdog" below) and whether the slot is active
- While a copy runs, the bytes copied so far (PG14+, `pg_stat_progress_copy`)
- Once at start, the watchdog limit in force and where it came from, the source's `max_slot_wal_keep_size` (a warning when the limit is at or above it), and a nonzero PG18 `idle_replication_slot_timeout`

**Expected output** (the line `src/steps/watch.ts` logs each poll; figures illustrative):
```
sync 2/3 ready (init=0 copy=1 synced=0) | WAL retained 412MB | slot active | copying 1.2/2.8GB ~42%
```

Let `watch` run until all tables show `ready`. For large databases, this can take hours.

**Slot retention cap vs the watchdog.** The watchdog protects the source disk by aborting `watch`
when the slot retains too much WAL. The source can also cap retention itself with
`max_slot_wal_keep_size` (MB, `-1` = unlimited, the Postgres default): past the cap, at the next
checkpoint, Postgres removes WAL the subscriber has not read and marks the slot
`wal_status = lost`. A lost slot cannot resume, so the migration restarts from a new copy. If the
watchdog limit is at or above the cap, the slot is lost before the watchdog can abort.

The watchdog limit comes from one of three places, and `doctor` and `watch` both say which:

| `watchdog.maxRetainedWalMb` | Source `max_slot_wal_keep_size` | Limit in force |
|---|---|---|
| unset (the default) | a finite value, e.g. 512 | 75% of it (384 for 512): derived, so the watchdog fires first |
| unset | `-1` (unlimited), unreadable, or no such parameter (PG < 13) | 2048 |
| set | any | the value you set; `doctor` and `watch` warn when it is at or above a finite cap |

The 75% leaves room for the poll interval and for Postgres enforcing the cap only at checkpoint
time (a judgment call, not a measurement). An explicit value is never changed. Setting
`maxRetainedWalMb: 2048` in the config counts as setting it, so a config copied from an older
example keeps the old behavior and warns against a 512 MB cap: delete the key to get the derived
limit. On a source capped at 512 MB the effective limit is therefore 384 MB, and a copy whose slot
retains more aborts there; raise the cap (below) when the copy needs more.

`doctor` reads the live cap, takes two `pg_current_wal_lsn()` samples a few seconds apart (plus the
`pg_stat_wal` average since its last reset, PG14+) and prints how long a stalled subscriber needs
to reach the cap and the watchdog limit. `watch` prints the limit, its origin and the cap once at
start, and warns on the same condition. To fix a warning, lower `watchdog.maxRetainedWalMb` below
the cap (the warning suggests 75% of it) or raise the cap where the platform allows it: on
Supabase `supabase postgres-config update --remote=<ref> --experimental --config
max_slot_wal_keep_size=<n>GB` (CLI only, no restart; the extra WAL needs source disk headroom).
The rate is a worst case between a short sample and a long average, not a forecast.

What the sources say about the default: Postgres ships `-1`
(https://www.postgresql.org/docs/current/runtime-config-replication.html). Supabase's Postgres
image sets `max_slot_wal_keep_size = 512` (MB) in `postgresql.conf` (`supabase/postgres`
`ansible/files/postgresql_config/postgresql.conf.j2`; read in the `17.12.0.006` image), and the
database-size docs say "by default, `max_slot_wal_keep_size` limits this to about 512 MB" under
the heading "Write Ahead Log (WAL) on the Free Plan"
(https://supabase.com/docs/guides/platform/database-size). Whether a paid-plan project keeps
that value was not checked, which is why `doctor` and `watch` read the live setting instead of
assuming one.

**Idle slot timeout (PG18+).** PostgreSQL 18 added `idle_replication_slot_timeout`, a second way
to lose the slot that ignores how much WAL it retains. The PG18 docs
(https://www.postgresql.org/docs/18/runtime-config-replication.html) say it invalidates
replication slots "that have remained inactive (not used by a replication connection) for longer
than this duration"; the unit is seconds when none is given, `0` (the default) disables it, it is
set in `postgresql.conf` or on the command line (`pg_settings.context` is `sighup`), and the
invalidation happens during a checkpoint, so it lags the timeout until the next one (checkpoints
run at `checkpoint_timeout` intervals). The idle time is measured from `pg_replication_slots.inactive_since`. It
does not apply to slots that do not reserve WAL or to slots synced onto a standby. On a PG 18.7
scratch server a logical slot with no connection read `wal_status = lost`,
`invalidation_reason = idle_timeout` after a checkpoint past a 2 s timeout, while a logical slot a
`pg_recvlogical` was streaming stayed `reserved`. PG17 has no such parameter
(`unrecognized configuration parameter`), so pgmig reads it from `pg_settings` by name, which
returns no row on PG13-17 instead of raising. `doctor` warns when it is nonzero, quoting the value
and what it means: a subscription that is stopped or disabled, or a pause between `replicate` and
`watch`, longer than the timeout loses the slot. `watch` prints it once at start when nonzero.
Keep the subscription running, or set it to `0` on the source where the platform allows it.

### Step 4: Stop writes to the source

**This is the only moment of downtime.** Put your application in read-only mode or take it
down. Do NOT skip this step -- the cutover will fail if writes are still flowing.

### Step 5: Reconcile (checksum verification)

**Run this AFTER you have stopped writes** (Step 4), otherwise in-flight rows will show as
spurious diffs.

```bash
bun start reconcile
```

**What it does:** Compares row data between source and target using chunked checksums (256
buckets by default). If any rows differ, it reports the exact divergent rows.

**Expected output (pass):**
```
RECONCILE PASSED -- all 256 buckets match
```

**Expected output (fail):**
```
RECONCILE FAILED -- 1 bucket mismatch
  Table public.users: row id=42 missing_on_target
```

**If reconcile fails:** Do NOT proceed to cutover. Investigate the mismatch. You can restart
writes on the source, tear down replication with `teardown`, and fix the issue.

### Step 6: Cutover (drain lag, resync sequences, drop subscription)

```bash
bun start cutover --with-auth-data    # drop --with-auth-data if the source has no Auth users
```

**What it does:**
1. Drains remaining replication lag to 0 (waits up to 300 seconds by default)
2. Verifies writes are actually stopped (samples WAL position twice)
3. Resyncs sequence values (serial/IDENTITY columns) so new inserts don't collide
4. With `--with-auth-data`: dumps the source's `auth` rows (`auth.schema_migrations` excluded)
   and, in one transaction on the target, empties its auth tables and loads them. The dump in
   `--out-dir` holds password hashes and refresh tokens; delete it once cutover is verified. If
   the reload fails nothing is committed and the subscription stays, so fix and re-run.
5. Drops the subscription (replication stops permanently)

Stop the source's Auth traffic (sign-ins, token refreshes) along with the app's writes: a
refresh on the source after the dump is not on the target, and that user signs in again.

**Expected output:**
```
Lag: 0 bytes (drained)
Writes stopped: confirmed (WAL not advancing)
✓ Sequences resynced: 3
✓ Subscription dropped
✓ CUTOVER COMPLETE
```

**If the cutover fails** (lag won't drain because writes are still happening):
```
✗ Lag did not drain -- WAL is still advancing
  Writes may not be stopped. Check your application.
```

**If you need more time for lag to drain:**
```bash
bun start cutover --max-lag-wait 600
```

**After cutover completes:**
- Repoint your application to the target database (change the connection string)
- Add any cron jobs on the target now
- Re-enable scheduled jobs that were paused

### Step 7: Copy non-database config (Supabase only)

```bash
# Preview what will be copied (read-only)
bun start config-sync --dry-run

# Apply the changes
bun start config-sync
```

**What it does:** Copies project configuration (Auth settings, Realtime settings, PostgREST
settings, Storage settings, pooler config) via the Supabase Management API. Secrets (SMTP
passwords, OAuth client secrets) are NOT copied by default.

**The JWT signing secret + API keys are NEVER copied.** New project = new keys by design.
Sessions can still survive when the auth rows were reloaded at cutover: the refresh token a
client holds works on the new project, the access token it holds does not until the client
refreshes, and supabase-js only finds the stored session if `storageKey` is pinned to the old
key (default `sb-<first label of the project hostname>-auth-token`). Otherwise users sign in
once. Details in docs/RUNBOOK.md section 9.

### Step 8: Match billable infra (optional, Supabase only)

```bash
# Preview what will be changed (read-only)
bun start provision

# Apply the changes (this changes the bill!)
bun start provision --confirm
```

**What it does:** Adjusts the target project's compute size, disk size, PITR (Point-In-Time
Recovery), IPv4 add-on, and backup schedule to match the source. This is a **billable** change.

### Step 9: Post-migration health check

```bash
bun start verify
```

**What it does:** Runs Supabase advisors on the target (RLS policies, primary keys, performance
lints) and fails if any issues are found. Exit 0 = healthy, exit 1 = issues found.

### Step 10: Tear down replication objects

```bash
bun start teardown
```

**What it does:** Safely drops the subscription, slot, and publication in the correct order.
Idempotent -- safe to run even if some objects were already dropped.

---

## Quick Start B -- Sandbox (practice on throwaway projects)

Use this to practice the full pipeline without touching real data. It creates temporary Supabase
projects, runs the pipeline, then deletes everything.

```bash
# Create a throwaway source+target pair, seed data, write config files
bun start sandbox up --org <your-org-id>

# Check the sandbox status (shows the config files to use)
bun start sandbox status

# Now run the pipeline using the sandbox config files:
# (the sandbox up command prints the exact commands)
bun start -c migrate.sandbox.yaml doctor
bun start -c migrate.sandbox.yaml bootstrap --confirm
bun start -c migrate.sandbox.yaml replicate
bun start -c migrate.sandbox.yaml watch
bun start -c migrate.sandbox.yaml reconcile
bun start -c migrate.sandbox.yaml cutover
bun start -c migrate.sandbox.yaml teardown

# When done: delete both projects
bun start sandbox down
```

---

## Quick Start C -- Postgres major-version upgrade rehearsal

This is a **separate workflow** from the migration pipeline. Use it when you want to rehearse a
Postgres in-place major-version upgrade (e.g. PG 15 to 17) on production-like data before running
the real upgrade. No `migrate.config.yaml` is needed -- flags and env vars only.

### Step C1: Upgrade doctor (readiness audit)

```bash
SOURCE_DB_URL="postgresql://postgres:password@db.<ref>.supabase.co:5432/postgres" \
  bun start upgrade doctor --to 17
```

**What it does:** Read-only audit of the source. Checks for:
- Extensions deprecated on the target major version
- `reg*` columns referencing system OIDs
- Logical replication slots (foreign slots that could hold WAL)
- Roles using `md5` password encryption (may fail to connect after upgrade)
- Schema shapes that fail (or silently change) in the restore step of `pg_upgrade`: comparisons of
  extension types (ltree, hstore, citext, ...) written as `IS [NOT] DISTINCT FROM`, `NULLIF` or a simple
  `CASE x WHEN` in trigger `WHEN` clauses, defaults, generated columns, checks, index expressions and
  predicates, RLS policies and views (the restore runs with an empty `search_path`); stored generated
  columns that call a function no longer `IMMUTABLE`; C functions bound to a version-pinned library file
  such as `$libdir/<name>-2.7`; logged sequences owned by unlogged tables
- Extensions whose support on the target depends on the provider's build (pgroonga on PG17)
- Estimated downtime based on database size
- Warnings only, never a blocker (`src/upgrade/doctor-capacity.ts`):
  - **Collation record + REINDEX plan** -- the database's `datcollate` / `datctype` / provider and recorded vs
    actual collation version (PG15+), `pg_collation` objects with a stale version, and the indexes whose key
    columns use a libc/ICU collation other than `C`/`POSIX` (biggest first, with sizes). `pg_upgrade` reuses
    index files as-is, so after an upgrade onto a different libc/ICU these may need `REINDEX`
  - **Lock-table headroom** -- relations per database (tables, indexes, toast, sequences/views) against
    `max_locks_per_transaction x (max_connections + max_prepared_transactions)`; warns at >= 50% (SQLSTATE 53200
    "out of shared memory" during the schema restore). Raise `max_locks_per_transaction` on source and target first
  - **Freeze debt** -- `age(datfrozenxid)` / `mxid_age(datminmxid)` per database against `autovacuum_freeze_max_age`
    / `autovacuum_multixact_freeze_max_age`, plus the oldest tables
  - **Hot-standby parameters** -- when physical replicas stream from the source, the five settings standbys must
    keep equal to or above the primary's (`max_connections`, `max_worker_processes`, `max_wal_senders`,
    `max_prepared_transactions`, `max_locks_per_transaction`)

**Expected output:**
```
✓ No deprecated extensions found
✓ No foreign replication slots
✗ 2 roles use md5 passwords (will fail to connect after upgrade)
  -> Fix: ALTER ROLE <name> WITH PASSWORD 'newpassword';
✓ DB size: 2.8 GB -> estimated client-visible downtime: ~15 min (fixed overhead) + ~30 sec (copy)
✓ post-upgrade tail ~4 min (reported separately, not in the downtime window)
```

**Exit code:** 0 = pass (no hard blockers), 1 = at least one hard blocker found.

### Step C2: Upgrade capture (dump the source)

```bash
SOURCE_DB_URL="postgresql://postgres:password@db.<ref>.supabase.co:5432/postgres" \
  bun start upgrade capture --out-dir capture --max-gb 10
```

**What it does:** Dumps roles, schema, and data into a local directory (`capture/`). Creates a
`manifest.json` with version, size, and extension inventory. Refuses to capture if the database
is larger than `--max-gb` (10 GB default) unless `--force` is used. Before dumping it runs the
Step C1 doctor audit against the source (`--to <major>`, default 17); a hard blocker stops the
capture, and `--skip-doctor` captures anyway.

**For Supabase sources with auth data:**
```bash
SOURCE_DB_URL="postgresql://..." \
  bun start upgrade capture --out-dir capture --with-auth-data
```

**Expected output:**
```
✓ Capture complete: 2.8 GB, 3 extensions, 27 tables
  Manifest: capture/manifest.json
```

### Step C3: Upgrade lab (time a real pg_upgrade in Docker)

**Option 1: With real captured data:**
```bash
bun start upgrade lab --capture-dir capture --runs 3 --keep
```

**Option 2: Without real data (seed a fixture instead):**
```bash
bun start upgrade lab --seed-gib 0.5 --runs 3
```

**What it does:** Starts two Docker containers (old version and new version), restores the
captured data (or seeds a fixture), snapshots the old data directory, runs `pg_upgrade --link`
N times (fresh snapshot copy per run), and runs post-upgrade `ANALYZE`. Emits a timing report.

**Expected output:**
```
Run 1: 3.6s  (pg_upgrade --link)
Run 2: 3.8s  (pg_upgrade --link)
Run 3: 3.7s  (pg_upgrade --link)
Average: 3.7s
```

**With `--keep`:** Leaves both containers running so you can run `upgrade verify` next.
**With `--prod-bytes`:** Extrapolates the production downtime window:
```bash
bun start upgrade lab --capture-dir capture --runs 3 --keep --prod-bytes 100000000000
```

### Step C4: Upgrade verify (prove data-identical)

```bash
SOURCE_DB_URL="postgres://postgres:postgres@localhost:55440/postgres" \
  TARGET_DB_URL="postgres://postgres:postgres@localhost:55441/postgres" \
  bun start upgrade verify
```

**What it does:** Compares the pre-upgrade copy (at `SOURCE_DB_URL`) and the upgraded cluster
(at `TARGET_DB_URL`) using chunked-checksum reconcile. Also checks extension versions, auth
schema row sanity, and md5-role status. Exit 0 = data-identical, exit 1 = divergence found.

The run ends with a per-table summary (one row per table: `OK`, `DIFF` with the mismatched-bucket
count, or `MISSING` on the upgraded cluster) and the path of the reconcile JSON report. In a
`docker run --rm` container that report is deleted with the container: mount `--out-dir` to keep
it (`-v "$PWD/ledger:/ledger" ... upgrade verify --out-dir /ledger`). Without the mount the
per-table summary in the container log is what remains.

**Integrity gate (`--integrity`).** A checksum reconcile cannot see damage that only breaks other
code paths: `pg_upgrade` has reported success on a target with missing TOAST chunks, a zero-page
index and a sequence behind its table. `upgrade verify --integrity` adds six read-only checks on the
upgraded cluster, each printed as `OK`, `WARN`, `FAIL` or `NOT RUN`; only `FAIL` makes verify exit 1.

| Check | What it looks at |
|---|---|
| `amcheck` | `bt_index_check(..., heapallindexed => true)` on every btree index of user schemas (smallest first, 15 min budget per phase, `--amcheck-budget`); with `--heap`, `verify_heapam` with TOAST checks on user tables. Every failure is collected. amcheck is never created unless you pass `--install-amcheck` (superuser; dropped again after the run); otherwise the check is `NOT RUN` and prints the `CREATE EXTENSION amcheck` to run |
| `sequences` | every column-owned sequence (serial and identity) has `last_value >= max(column)`; a sequence behind its table means duplicate-key errors after cutover (the fix is printed) |
| `invalid-indexes` | `pg_index.indisvalid` or `indisready` false |
| `collation` | recorded collation versions (`pg_database.datcollversion` on PG15+, `pg_collation.collversion`) against the installed ones: a mismatch means indexes on text columns need a `REINDEX` |
| `server-log` | counts SQLSTATE `XX000`/`XX001`/`XX002` and the messages `could not access status of transaction`, `uncommitted xmin`, `missing chunk number`, `unexpected chunk number`, `invalid page in block`, `contains unexpected zero page`, `contains corrupted page at block` in the server log (a message or `XX001`/`XX002` is `FAIL`; `XX000` alone is `WARN`, since it is the code of any internal error; needs `pg_ls_logdir` + `pg_read_binary_file`, i.e. superuser, or `pg_monitor` plus `GRANT EXECUTE ON FUNCTION pg_read_binary_file(text, bigint, bigint)`, and a `log_directory`); otherwise `NOT RUN` with the `grep` to run by hand. `--log-since 'YYYY-MM-DD HH:MM:SS'` skips lines before a fix. `uncommitted xmin` (a tuple hinted committed whose xmin `pg_xact` reports aborted) only surfaces when VACUUM tries to freeze it; a clean amcheck run did not catch it in the case this gate comes from, so the log is what flags it |
| `freeze` | `age(datfrozenxid)` per database, appended with a timestamp to `<out-dir>/freeze-progress.json`; a re-run at least 24 h later reports whether `datfrozenxid` advanced and `FAIL`s when it did not although the age is past `autovacuum_freeze_max_age` |

The checks run against the one database in `TARGET_DB_URL`; run verify once per database for amcheck,
sequences, indexes and collations (freeze and the log are cluster-wide). The full result is written to
`<out-dir>/integrity-<epoch-ms>.json` (mount `--out-dir` in a `docker run --rm` container). If reconcile
dies reading a damaged row, the gate still runs and verify fails.

**Expected output (pass), abridged; the lines are the ones `src/upgrade/verify.ts` prints:**
```
✓ extension versions identical on both sides
✓ auth.users: pre-upgrade 142 vs upgraded 142
✓ VERIFY PASSED - upgraded cluster is data-identical
```

**Expected output (fail), abridged:**
```
⚠ extension pgjwt: pre-upgrade 1.0 -> upgraded 1.1 (expected on a major jump - ...)
✗ RECONCILE FAILED - see mismatched buckets / examples above
✗ VERIFY FAILED
```

An extension version change is a warning and does not fail verify on its own; a reconcile
mismatch, a row-count difference on an auth table or a `FAIL` from the integrity gate does.

---

## Command Reference

Every command listed here. Run any of these with `bun start <command>`.

### Migration pipeline

```bash
# Readiness checklist: connection shape, wal_level, replica identity, extension versions,
# cross-schema FKs, foreign replication slots, max_slot_wal_keep_size vs the watchdog limit (with
# a time-to-loss estimate), custom GUC overrides, source lock-table capacity vs the tables pg_dump
# locks; with a target: target lock-table capacity vs schema size, locale/collation parity,
# C library (glibc vs musl), CPU architecture.
# --source-only skips target checks (use when target isn't created yet)
# --all-schemas: size the lock checks for `bootstrap --all-schemas` (managed Supabase schemas dumped too)
bun start doctor --source-only
```

```bash
# Read-only hard-gate checks (subscribe grant, replication capacity, replica identity).
# Throws on failure.
bun start preflight
```

```bash
# Prepare the target: enable extensions + restore roles + schema from source.
# Preview by default; --confirm applies the changes.
# --all-schemas: include Supabase managed schemas (auth/storage/...)
# --with-auth-data: also copy a SNAPSHOT of the auth rows (testing only; cutover reloads them)
# --out-dir <path>: directory for dumped SQL files (default: ledger)
bun start bootstrap --confirm
```

```bash
# Create publication + slot + subscription on target. Starts the initial copy.
# Refuses replication.copyData: false unless --confirm-target-aligned asserts that the
# target already equals the source (drained reverse replication, RUNBOOK section 12).
bun start replicate
```

```bash
# Poll initial-sync state + WAL-bloat watchdog: one line per poll (tables ready/copying,
# WAL retained, slot state, copy bytes). Run until all tables are ready.
bun start watch
```

```bash
# Checksum source vs target. Chunked mode (256 buckets) by default.
# --mode full: single aggregate (small tables only)
# --buckets <n>: bucket count (default: 256)
# --max-examples <n>: max divergent rows to report (default: 20)
# --out-dir <path>: directory for reconcile JSON report (default: ledger)
bun start reconcile
```

```bash
# Drain lag to 0, resync owned sequences, drop subscription.
# --max-lag-wait <sec>: seconds to wait for lag to drain (default: 300)
# --out-dir <path>: directory holding the translated-schema sign-off manifest (default: ledger)
bun start cutover
```

```bash
# Drop subscription/slot/publication safely. Idempotent.
bun start teardown
```

### Verification

```bash
# Post-migration health gate: run Supabase advisors on the target.
# --fail-on <level>: gate threshold (error | warn | info, default: error)
# --out-dir <path>: directory for the verify JSON report (default: ledger)
# --json: emit result as JSON on stdout
bun start verify
```

### Config and infra (Supabase only)

```bash
# Copy non-data config via Management API (auth, realtime, postgrest, storage, pooler).
# Secrets stripped by default.
# --dry-run: diff only, do not apply
bun start config-sync --dry-run
```

```bash
# Copy billable infra (compute size, PITR/IPv4, disk, backup schedule).
# Preview by default; --confirm applies (changes the bill).
bun start provision --confirm
```

```bash
# Move a project into another org.
# <org-slug>: target org slug
# <token>: claim token from the source org
# Preview by default; --confirm performs the claim.
bun start claim <org-slug> <token> --confirm
```

### Edge Functions and Storage (Supabase only)

```bash
# Transfer Edge Functions from source to target.
# --dry-run: print commands only
bun start functions --dry-run
```

```bash
# Push storage objects from local directory to target.
# <localDir>: directory containing storage objects to upload
# --dry-run: print commands only
bun start storage ./storage-dir --dry-run
```

### Schema translation (non-Postgres sources)

```bash
# Draft target Postgres DDL from MySQL information_schema. Never auto-applies.
# --out-dir <path>: directory for target-schema.sql + decisions manifest (default: ledger)
# --apply: also apply the drafted DDL to the TARGET (mutates it)
# --sign-off: ratify the existing draft so cutover may proceed
# --json: emit draft as JSON on stdout
bun start translate --out-dir ledger
```

### Autonomous run (CI / Lambda)

```bash
# Execute the pipeline end-to-end. Exit 0 iff all phases through the requested stop pass.
# --through <phase>: stop after this phase (preflight | replicate | watch | reconcile | cutover)
# --json: emit NDJSON events on stdout (human logs to stderr)
# --confirm-writes-stopped: required to allow --through cutover
# --confirm-target-aligned: replicate phase with replication.copyData: false (see Step 2)
# --max-lag-wait <sec>: cutover lag-drain wait (default: 300)
bun start run --through reconcile --json
```

```bash
# Cutover is destructive and refused unless you assert writes are stopped:
bun start run --through cutover --confirm-writes-stopped [--with-auth-data]
```

### Status (one-shot snapshot)

```bash
# One-shot replication snapshot for a scheduled watcher.
# --json: emit a single JSON object on stdout
# --require-synced: exit non-zero unless all tables are ready
bun start status --json
```

### Migration guide (knowledge base)

```bash
# Enablement playbook for a migration source.
# <target>: managed Postgres provider (azure, supabase, ...) or heterogeneous engine (mysql, sqlserver)
# --role: limit to 'source' or 'target' role
# --json: emit the guide as JSON on stdout
bun start guide supabase
```

```bash
bun start guide mysql
```

### Knowledge base maintenance

```bash
# Flag KB items whose guidance hasn't been re-verified recently.
# --max-age-days <n>: staleness threshold (default: 90)
# --json: emit drift report as JSON on stdout. Exit 1 if stale items found.
bun start kb drift
```

### Upgrade rehearsal (PG major-version upgrade)

```bash
# Read-only major-upgrade readiness audit of the source.
# --to <major>: target Postgres major version (default: 17)
# --db-url <url>: source connection string (default: SOURCE_DB_URL)
# --copy-mb-per-sec <n>: assumed client-visible data-upgrade copy throughput for the downtime window, in MB/s (default: 100, ~10 s per GB)
# --copy-mbps <n>: DEPRECATED megabit/s spelling (value / 8 -> MB/s); use --copy-mb-per-sec
# --fixed-overhead-sec <n>: assumed fixed platform overhead in seconds (default: 900)
# --tail-mbit-per-sec <n>: assumed post-upgrade tail throughput, in megabits/s (default: 100, ~80 s per GB); reported apart from the downtime window
bun start upgrade doctor --to 17
```

```bash
# Dump roles + schema + data of the source into a local directory.
# --db-url <url>: source connection string (default: SOURCE_DB_URL)
# --out-dir <path>: capture output directory (default: capture)
# --max-gb <n>: refuse to capture above this size unless --force (default: 10)
# --force: capture even above --max-gb
# --all-schemas: include Supabase-managed schemas
# --with-auth-data: also dump auth schema row data separately
# --to <major>: target major the doctor step audits against (default: 17)
# --skip-doctor: do not run `upgrade doctor` before the dump (a doctor blocker otherwise stops the capture)
bun start upgrade capture --out-dir capture --max-gb 10
```

```bash
# Docker lab: time a real pg_upgrade --link N times on production-like data.
# --from <major>: source Postgres major version (default: 15)
# --to <major>: target Postgres major version (default: 17)
# --runs <n>: pg_upgrade timing runs (default: 3)
# --capture-dir <path>: capture directory from `upgrade capture`
# --seed-gib <n>: fixture + size-targeted seed instead of a capture (GiB)
# --image <flavor>: lab image flavor (auto | pgdg | supabase, default: auto)
# --from-image <ref>: supabase/postgres image for old major (supabase flavor)
# --to-image <ref>: supabase/postgres image for new major (supabase flavor)
# --prod-bytes <n>: production DB size in bytes (extrapolated downtime estimate)
# --keep: keep lab containers running afterwards (for upgrade verify)
# --clean: tear down the lab containers and exit
# --work-dir <path>: lab scratch directory (default: .upgrade-lab)
bun start upgrade lab --capture-dir capture --runs 3 --keep
```

```bash
# Prove the upgraded cluster is data-identical via chunked-checksum reconcile.
# --include-managed: also diff Supabase-managed schemas (auth/storage/...)
# --out-dir <path>: directory for reconcile JSON report (default: ledger); mount it in a `docker run --rm` container or the report is lost on exit
# --max-examples <n>: max divergent rows to report per table (default: 20)
# --integrity: also run the post-upgrade integrity gate on the upgraded cluster (read-only;
#   amcheck, owned sequences, invalid indexes, collation versions, server log, freeze progress);
#   FAIL exits 1, NOT RUN is listed. See Step C4.
#   --heap: add amcheck verify_heapam (+TOAST) on user tables (slow)
#   --install-amcheck: CREATE EXTENSION amcheck when missing (superuser; dropped after the run)
#   --amcheck-budget <minutes>: time budget per amcheck phase (default 15, 0 = unbounded)
#   --log-since <timestamp>: only count server-log lines at or after 'YYYY-MM-DD HH:MM:SS'
# Ends with a per-table summary (OK / DIFF / MISSING per table) and the report path.
bun start upgrade verify
```

```bash
# The upgrade group also responds to the `pgupgrade` alias:
bun start pgupgrade doctor --to 17
bun start pgupgrade capture --out-dir capture --max-gb 10
bun start pgupgrade lab --capture-dir capture --runs 3
bun start pgupgrade verify
```

```bash
# And the `rehearse upgrade` group (same subcommands, nested under rehearse):
bun start rehearse upgrade doctor --to 17
bun start rehearse upgrade capture --out-dir capture --max-gb 10
bun start rehearse upgrade lab --seed-gib 0.5
bun start rehearse upgrade verify
```

### Sandbox (throwaway Supabase pair for rehearsal)

```bash
# Create a throwaway Supabase source+target pair, seed the source,
# write migrate.sandbox.yaml + .env.sandbox.
# --org <id>: Supabase org slug (required)
# --rows <n>: documents to seed on the source (default: 3000)
# --payload <bytes>: approx payload bytes per document (default: 2000)
# --src-region <r>: source region (default: eu-central-1)
# --tgt-region <r>: target region (default: eu-west-1)
bun start sandbox up --org <org-id>
```

```bash
# Check sandbox status.
bun start sandbox status
```

```bash
# Delete both sandbox projects + remove the generated files.
bun start sandbox down
```

### Rehearsal harness (test rig)

```bash
# Live replication/reconcile against a throwaway Docker Postgres pair.
bun start rehearse integration
```

```bash
# Seed source data for rehearsal (batched, concurrent, server-side generation).
# --rows <n>: row count (default: 100000)
# --payload <bytes>: approx payload bytes per row (default: 6000)
bun start rehearse seed --rows 100000 --payload 6000
```

```bash
# Seed to a target size in GiB.
# --gib <n>: target table size (default: 10)
# --payload <bytes>: approx payload bytes per row (default: 6000)
# --batch <rows>: rows per insert batch (default: 50000)
# --concurrency <n>: parallel insert batches (default: 4)
bun start rehearse seed-size --gib 10 --payload 6000
```

```bash
# Full scale rehearsal: seed-to-size -> run -> fault gate -> teardown (throwaway pair).
# --gib <n>: target source size (default: 10)
# --payload <bytes>: approx payload bytes per row (default: 6000)
# --batch <rows>: rows per insert batch (default: 1000)
# --concurrency <n>: parallel insert batches (default: 4)
# --chaos <scenario>: fault scenario to inject
# --chaos-arg <value>: argument for the chaos scenario
bun start rehearse run --gib 10
```

```bash
# Inject a fault scenario into the rehearsal pair.
# <scenario>: drop-replica-identity | lose-row | corrupt-row | stall-subscriber |
#             desync-sequence | tsearch-drift
# --arg <value>: scenario argument (table / subscription name)
bun start rehearse chaos lose-row
```

```bash
# Drive continuous write load with an append-only id ledger.
# --ledger <path>: ledger file path (default: ledger/written_ids.log)
# --interval <ms>: ms between inserts (default: 50)
# --duration <sec>: stop after N seconds (default: run until Ctrl-C)
bun start rehearse writer --ledger ledger/written_ids.log
```

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `GSSAPI negotiation error` or `unsupported version` when running `bootstrap` | Local `pg_dump`/`psql` version is older than the source server's major version. The client library uses GSSAPI negotiation, which fails when the versions don't match. | Install a newer postgres client: `brew install postgresql@17` (macOS), `apt install postgresql-client-17` (Debian/Ubuntu). The local version only needs to be >= the source version. |
| `doctor` reports `NOT READY` -- pooler detected in SOURCE_DB_URL | You set `SOURCE_DB_URL` to the pooler host (`*.pooler.supabase.com`). The pooler cannot stream logical replication. | Change `SOURCE_DB_URL` to the **direct** host (`db.<ref>.supabase.co:5432`). If you have no IPv6, set `SOURCE_REPLICATION_URL` to the direct host and keep `SOURCE_DB_URL` on the pooler (Option C). |
| `doctor` reports `NOT READY` -- cannot reach direct host | Your machine has no IPv6 route to the direct host, and the project does not have the IPv4 add-on. | Run from an IPv6-capable host (Option A) or enable the IPv4 add-on in the dashboard (Option B, ~$6/mo). |
| Users can't sign in on the target after cutover, or rows reference users the target doesn't have | Auth rows never reached the target, or a `bootstrap --with-auth-data` snapshot missed everything Auth wrote afterwards. Logical replication does not carry `auth` (`replicate` refuses it). | Re-run the auth reload inside a write stop: `bun start cutover --with-auth-data` while the subscription still exists; after it is dropped, dump `auth` with `supabase db dump --data-only --schema auth -x auth.schema_migrations` and restore it with `session_replication_role = replica`. |
| `replicate` refuses with `the source holds initial-copy slots from another subscription` | Another target's initial copy is still running against this source (or left a stale slot). Two targets copying at once can collide on the slot name and one stops streaming without an error. | Wait until the other target shows every table `r`, then re-run. If no other target exists, check the named slot stays inactive and drop it on the source with `SELECT pg_drop_replication_slot('<slot>');`. |
| `replicate` refuses with `replication.copyData is false` | The config has `copyData: false`, which copies nothing and starts at a slot created when `replicate` runs; a target loaded earlier from a live source misses the commits in between, and only `reconcile` would show it. | If the target is a clone, restore or dump of a source that kept taking writes, set `copyData: true`. Only for a target that already equals the source with no commit landing before the slot exists (drained reverse replication, RUNBOOK section 12), re-run with `--confirm-target-aligned`. |
| `replicate` refuses with `service-owned tables` | `replication.tables` lists `auth`, `storage`, `realtime`, `supabase_functions`, `supabase_migrations` or `vault` tables. | Remove them; auth rows move with `cutover --with-auth-data`, Storage objects with `bun start storage`. |
| `CREATE SUBSCRIPTION` hangs until a statement timeout | The source has network restrictions that do not allow the target's outbound address. | Run `doctor`: it checks the target's IPv6 address against the source's allow list and prints the `supabase network-restrictions update ... --append` command (with the IPv4 add-on on the source, it prints how to read the target's IPv4 address instead). |
| `watch` shows a table stuck in `copy` and warns `subscription ... is ERRORING (apply errors=..., table-sync errors=...)`, and the target logs `could not receive data from WAL stream: ERROR: canceling statement due to statement timeout` every 2 minutes | On a Supabase source the `postgres` role is capped by the 2 min global `statement_timeout` (supabase.com/docs/guides/database/postgres/timeouts). The subscription CONNECTION is dialled by the target's tablesync worker, so the timeout cancels any initial COPY longer than two minutes and the table restarts forever (live run 2026-11-09, 4M rows, 16 restarts). | Fixed in ae33443: `replicate` adds `options=-c statement_timeout=0` to the subscription CONNECTION unless one is set. On an older pgmig, put `?options=-c%20statement_timeout%3D0` on `SOURCE_REPLICATION_URL`. |
| After cutover, a custom login role cannot connect to the target | Database roles are dumped without passwords (`pg_dumpall --roles-only --no-role-passwords`). The role exists on the target but has no password. | Reset the password on the target: `ALTER ROLE <name> WITH PASSWORD '<new-password>';` |
| `upgrade doctor` warns about roles using `md5` passwords | The source uses `md5` password encryption, which is deprecated (or removed) on the target major version. After upgrade, these roles cannot authenticate. | Change each role to use `scram-sha-256`: `ALTER ROLE <name> WITH PASSWORD '<password>';` (this automatically upgrades to scram-sha-256). |
| `upgrade doctor` fails on `operator does not exist: public.ltree = public.ltree` (or hstore, ...) | pg_dump saves `search_path = ''` and writes `IS DISTINCT FROM`, `NULLIF` and simple `CASE` without an operator name, so the restore finds only `pg_catalog` operators. citext restores without error but compares as text. | Cast both sides to text, or write the comparison with a qualified operator (`a OPERATOR(public.=) b`), then recreate the trigger, constraint, index, policy or view before the upgrade. |
| `watch` warns `could not read pg_stat_subscription_stats ...` | The error-counter read failed once (a permission, a connection or a catalog problem); the warning is printed once per run and error-loop detection is off until a read works. The columns are looked up in the catalog first and only those that exist are read (`sync_error_count` on PG15-18, `sync_table_error_count` on PG19), so a rename this pgmig does not know reads as 0 rather than failing, and a server with neither counter prints the PG<15 detail line. | Read the message; run `SELECT * FROM pg_stat_subscription_stats` on the target by hand. A target below PG15 has no such view and prints one detail line instead. |
| `bootstrap` fails with `out of shared memory` (SQLSTATE 53200, hint `max_locks_per_transaction`); `doctor` reports `target lock table too small` | The schema restore is one transaction (`psql --single-transaction`), and every relation it creates (tables, indexes, sequences, views, TOAST tables) keeps its lock until the commit. The target's lock table holds `max_locks_per_transaction x (max_connections + autovacuum workers + max_worker_processes + max_wal_senders + 2 + max_prepared_transactions)` entries (PG17), and the schema needs more. | Raise `max_locks_per_transaction` on the target to the value `doctor` prints and restart (server start only). On Supabase: `supabase postgres-config update --remote=<ref> --experimental --config max_locks_per_transaction=<n>`. |
| `bootstrap` fails in `dump schema` with `pg_dump: error: query failed: ERROR: out of shared memory` (hint `max_locks_per_transaction`); `doctor` reports `source lock table too small for pg_dump` | `pg_dump` runs in one transaction and sends `LOCK TABLE ... IN ACCESS SHARE MODE` for every plain and partitioned table it dumps (`pg_dump.c` `getTables()` has the same relkind test in REL_14 to REL_18; indexes, TOAST tables, sequences and foreign tables take none; a PG 15 source server also keeps a lock on each view and materialized view, because it keeps the lock `pg_get_viewdef()` takes, whichever `pg_dump` major runs: 16 and later servers do not), holding all of them until it ends, plus about 153 system-catalog locks of its own (measured on `pg_dump` 15 to 18). `doctor --all-schemas` adds the managed Supabase schemas' tables, which `bootstrap --all-schemas` dumps. The source's lock table holds `max_locks_per_transaction x (max_connections + autovacuum workers + max_worker_processes + max_wal_senders + 2 + max_prepared_transactions)` entries (PG17) and the table count is past it. Measured on PG 17.12 with 2,752 nominal entries, `pg_dump` still ran to 4,800 tables and failed at 4,900, so `doctor`'s figure is the nominal limit and the server can hold more, unguaranteed. | Raise `max_locks_per_transaction` on the source to the value `doctor` prints and restart (server start only; Supabase: `supabase postgres-config update --remote=<ref> --experimental --config max_locks_per_transaction=<n>`). If the source cannot restart, dump in batches by hand: `bootstrap` has no schema-batch option (it runs one `pg_dump` over every app schema, plus the managed ones with `--all-schemas`), so run `pg_dump --schema-only --schema=<name>` per group of schemas (each run is its own transaction) and load the files onto the target yourself in place of bootstrap's schema step. |
| `doctor` warns that source and target run different C libraries (glibc vs musl) while a libc locale is in use | A musl-based database (`postgres:*-alpine`) reports `datcollate en_US.utf8` like a glibc one, but musl's `strcoll` is `strcmp`, so it orders text by codepoint. Measured 2026-12-04, `postgres:17-alpine` against `postgres:17-bookworm`: `'a' < 'B'` is false against true, and `pg_collation` holds only `C` and `POSIX` as libc rows (glibc: also `C.utf8`, `en_US`, `en_US.utf8`). The default-locale line compares names, provider and library version, and musl reports no version, so it reports a match. With C or ICU defaults on both sides the library line is `ok`, not a warning. A logical copy builds the target's indexes itself, so nothing corrupts, but `ORDER BY`, `<`/`>` and range scans on text differ after cutover. | Use a target on the same C library (a glibc image such as `postgres:*-bookworm`, or Supabase), or make the order explicit: an ICU collation (the Alpine images ship ICU) or `COLLATE "C"` where codepoint order is what the application relies on. |
| `doctor` reports extension version mismatch between source and target | An extension is installed on both sides but at different versions. The target may have a newer version that is not backward-compatible. | Update the extension on the target: `ALTER EXTENSION <name> UPDATE TO '<version>';` or match the source version. |
| `watch` aborts: `WAL watchdog: slot retains ...MB > ...MB limit (...)` | The replication slot is retaining too much WAL on the source, filling up disk space. The watchdog aborts to prevent the source from running out of disk. The parenthesis says where the limit came from: set in `watchdog.maxRetainedWalMb`, 75% of the source's `max_slot_wal_keep_size` (unset), or the 2048 default. | Speed up the initial copy (check for slow tables, especially those with STORED generated columns), or raise the watchdog limit (`watchdog.maxRetainedWalMb` in config) - but keep it below the source's `max_slot_wal_keep_size`, which `doctor` prints, or the slot is lost before the watchdog can fire. |
| `doctor` or `watch` warns `watchdog.maxRetainedWalMb=... is at or above the source's max_slot_wal_keep_size=...MB` | The source drops the slot (`wal_status=lost`) once it retains more than `max_slot_wal_keep_size`, so a watchdog limit at or above that value never fires first. This only happens for a value you set: with the key unset the limit is 75% of the cap. A config copied from an older example carries `maxRetainedWalMb: 2048`, above the 512 MB that Supabase's Postgres image sets. | Delete `watchdog.maxRetainedWalMb` to derive the limit (75% of the cap), or set it below the cap, or raise the cap where the platform allows (Supabase: `supabase postgres-config update --remote=<ref> --experimental --config max_slot_wal_keep_size=<n>GB`; needs source disk headroom). |
| `doctor` warns `source idle_replication_slot_timeout=...s` (PG18+) | The source invalidates a slot that is inactive (not used by a replication connection) for longer than this, at the next checkpoint, whatever the slot retains. A stopped or disabled subscription, or a pause between `replicate` and `watch`, longer than the timeout loses the slot (`wal_status=lost`, `invalidation_reason=idle_timeout`). | Keep the subscription running, or set `idle_replication_slot_timeout = 0` (the default) on the source where the platform allows it. If the slot is already lost, `teardown` and start again. |
| `watch` aborts: `replication slot INVALIDATED (wal_status=lost)` | The source recycled WAL the subscriber had not read (the slot passed `max_slot_wal_keep_size`, or was invalidated by another cause). A lost slot cannot resume. | `teardown`, fix the cause (see the row above and `doctor`'s time-to-loss line), and start again from `replicate`. |
| `provision` fails with `capacity` error | The target region does not have capacity at the requested compute size. | Try a smaller compute size, or choose a different region. Check capacity before the migration window. |
| `pg_cron` jobs fire on the target before cutover, modifying data that should not be touched yet | The target already has `pg_cron` enabled and the cron jobs from the source schema were restored by `bootstrap`. The jobs start running immediately on the target. | Before running `bootstrap`, pause cron jobs at the watermark. Add cron jobs to the target only **after** cutover. `doctor` warns about `cron.job` if it detects it. |
| `pgsodium` / vault root key not carried by dump/restore | The `pgsodium` root key is stored outside the database (in the Supabase platform) and is not included in any dump file. | Copy the key via the Management API (`GET /v1/projects/{ref}/pgsodium` on the source -> `PUT` on the target) while the source is still active, before anything is encrypted on the target: a target's own Vault data becomes undecryptable once its key is replaced, which is why `provision` does not do it. Only needed if you use column encryption / Vault. |
| Initial copy is very slow (e.g. ~11 MiB/s instead of ~80 MiB/s) | A table has a STORED generated column (e.g. a `tsvector` column for full-text search). Generated columns are recomputed per row on the subscriber during the initial copy, which is CPU-bound. Measured: **~7x slower** with the generated column. | For very large tables, define the generated column as a plain column on the target during sync, then convert it to generated after the copy completes. Or budget the extra hours. |
| `bootstrap` fails with `permission denied` or `must be superuser` | The database user does not have sufficient privileges to run `pg_dump` / `pg_dumpall` / `psql` with the required flags. On Supabase, the `postgres` role is not a superuser. | `bootstrap` is aware of Supabase's supautils restrictions. It filters out superuser-only objects (event triggers, `COMMENT ON EXTENSION`, publications, FDW grants) that would cause the restore to abort. Ensure you are using the direct host (not pooler) and the `postgres` role. |

---

## Safety Model

pgmig is designed to be **safe by default**. Every command is read-only unless you explicitly
opt in to mutations.

### Read-only by default

- `doctor`, `preflight`, `reconcile`, `status`, `watch`, `upgrade doctor` -- **never modify anything**.
- `bootstrap`, `provision`, `claim` -- **preview only** by default. Add `--confirm` to apply.
- `config-sync` -- **applies** by default. Add `--dry-run` to see the diff without applying;
  secrets are stripped either way unless `configSync.secrets` is set.
- `translate` -- **write only** by default. Add `--apply` to apply to the target.
- `cutover`, `teardown` -- these are **destructive** by design. `cutover` drops the subscription
  (replication stops permanently). `teardown` drops the subscription, slot, and publication.

### The confirm gates

| Command | Gate | What happens |
|---|---|---|
| `bootstrap` | `--confirm` | Without it, prints the `pg_dump`/`psql` plan and exits. |
| `provision` | `--confirm` | Without it, prints the billable changes and exits. |
| `claim` | `--confirm` | Without it, prints the claim preview and exits. |
| `run --through cutover` | `--confirm-writes-stopped` | Refuses to cutover unless you assert writes are stopped. |
| `translate` | `--sign-off` | Refuses to cutover (heterogeneous) until the schema draft is signed off. |

### The rollback point of no return

The migration is **lossless** up until the moment you repoint your application to the target
database. Before that:

- **Phase A (before cutover):** The source is still taking writes. The replication slot and
  subscription can be torn down with `teardown`. **No data loss.**
- **Phase B (after cutover, app NOT yet repointed):** Writes are stopped. The source has all
  data. The target has all data up to the cutover point. You can restart the migration or
  re-point the app to the source. **No data loss.**
- **Phase C (after app repointed):** The target is now taking writes. The source still has
  pre-cutover data but is missing post-cutover writes. **This is the point of no return.**
  Rolling back to the source loses every write the target took.

### Where logs are written

- All commands write a log file to `logs/<command>-<timestamp>.log` in the repo directory (override with `--log-file <path>`, disable with `--no-log-file`).
- The `reconcile` report writes to `ledger/reconcile-<timestamp>.json`.
- The `verify` report (with `--json`) writes to the configured `--out-dir` (default: `ledger/`).
- Error output goes to stderr. Use `--json` on `run`, `status`, `verify`, `translate` to get
  machine-readable output on stdout.

---

## Non-Supabase migrations

The replication engine is plain Postgres -- the integration suite runs it against vanilla
`postgres:16` containers with zero Supabase involvement. To migrate any PG15+ -> PG15+ pair
(self-hosted to self-hosted, self-hosted to Supabase, same-region tier change, project split):

- **Required:** source has `wal_level=logical`; the target role can `CREATE SUBSCRIPTION`;
  the schema (DDL) is loaded on the target first; connection strings are **direct** (not a
  transaction pooler).
- **Use:** `doctor`, `bootstrap`, `preflight`, `replicate`, `watch`, `reconcile`, `cutover`,
  `teardown`, `status`, `run` -- all engine-only and Supabase-agnostic.
- **Skip:** `config-sync` (no-ops without `SUPABASE_ACCESS_TOKEN`), `functions`
  (`functions.enabled: false`), `storage` (`storage.buckets: []`).

---

## Why this exists

A cross-region migration is ~7 independent workstreams. Most are already covered; this tool
fills the data-movement gap and reminds you of the rest:

| Workstream | Handled by | In this tool |
|---|---|---|
| Schema / DDL | `bootstrap` (or `supabase db push` / `pg_dump --schema-only`) | `bootstrap --confirm` does extensions + roles + schema |
| **Table data, low-downtime** | native logical replication | **`replicate` + `watch`** |
| Sequences | resync at cutover | `cutover` resyncs every owned sequence |
| Storage objects | `supabase storage cp` | `storage` wrapper |
| Edge Functions | `supabase functions download/deploy` | `functions` wrapper |
| Project config (Auth/Realtime/...) | Management API | `config-sync` (secrets opt-in) |
| JWT signing secret / API keys | nothing -- new project = new keys | never copied |
| Post-migration health gate | Management API advisors | `verify` (fails on RLS/PK/etc. lints) |
| Compute size / PITR / IPv4 / disk / backup schedule | Management API (billable) | `provision` (preview + gate) |
| Move project to another org | Management API claim token | `claim` (preview + gate) |

---

## Testing & Rehearsal

Four validation tiers:

```bash
bun test                  # 1. unit       -- pure logic, no DB, always runs
bun run test:integration  # 2. integration -- live replication + fault injection vs a Docker PG pair
bun run test:scale        # 3. scale      -- volume + safety-gate harness (Docker)
bun run test:live <org>   # 4. live       -- real throwaway Supabase projects (costs money)
```

---

## Layout

```
src/
  cli.ts              commander entry -- one subcommand per step
  config.ts           zod schema (YAML) + env secrets schema
  db.ts               source/target postgres clients; subscription conn string; withRetry
  mgmt.ts             Supabase Management API client
  steps/
    doctor.ts         automated readiness checklist (pre-migration)
    doctor-target.ts  doctor's source-vs-target checks: lock-table capacity, locale/collation, C library (glibc vs musl), CPU architecture
    doctor-source-locks.ts  doctor's source-side check: lock-table capacity against the tables bootstrap's pg_dump locks
    bootstrap.ts      target pre-step: extensions + roles + schema (pg_dump/psql; confirm-gated)
    run.ts            autonomous pipeline runner (CI/Lambda entry point)
    preflight.ts      read-only gate checks
    checks.ts         shared preflight/doctor SQL (subscribe grant, replication capacity)
    slot-retention.ts max_slot_wal_keep_size vs the watchdog (limit derived from the cap when unset), PG18 idle_replication_slot_timeout, WAL rate, time-to-loss, doctor/watch lines
    subscription-stats.ts  version-aware pg_stat_subscription_stats error counters for watch
    replicate.ts      publication + slot + subscription
    watch.ts          sync-state poll + WAL bloat watchdog
    reconcile.ts      counts + content-hash + ledger proof
    cutover.ts        lag drain + sequence resync + drop subscription
    teardown.ts       safe ordered cleanup
    status.ts         one-shot replication snapshot (for scheduled watchers)
    config-sync.ts    Management API config copy
    provision.ts      billable infra copy (compute/disk/pitr/ipv4/backup-schedule; confirm-gated)
    verify.ts         post-migration advisor health gate
    claim.ts          org-level project-claim
    sandbox.ts        throwaway Supabase pair for rehearsal (up/status/down)
    cli-wrappers.ts   supabase functions/storage wrappers
    translate.ts      MySQL->Postgres schema translation
  upgrade/
    doctor.ts         major-upgrade readiness audit
    doctor-capacity.ts  collation/REINDEX plan, lock-table headroom, freeze debt, standby parameters
    doctor-schema.ts  schema-shape restore blockers for the upgrade doctor
    capture.ts        dump roles + schema + data for upgrade lab
    lab.ts            Docker lab: time pg_upgrade N times
    verify.ts         prove upgraded cluster is data-identical
    verify-integrity*.ts  post-upgrade integrity gate (amcheck, sequences, invalid indexes,
                      collation, server log, freeze progress)
    source.ts         source-only connection helpers
  rehearsal/
    schema.sql        sandbox / rehearse-run fixture
    seed.ts           seed source data (far-future expiry)
    writer.ts         continuous write load + id ledger
test/                 *.test.ts (unit) + integration.test.ts + scale/live harnesses
docs/
  RUNBOOK.md          the step-by-step runbook
  MIGRATION-SCOPE.md  exhaustive what-migrates/what-doesn't
  GUIDED-MIGRATION.md design: guided knowledge-bearing advisor for heterogeneous to PG/Supabase
  HETEROGENEOUS.md    design: Debezium data plane behind a ReplicationEngine interface
```