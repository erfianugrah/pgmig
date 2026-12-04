# Changelog

All notable changes to pgmig are documented here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Pre-1.0, minor
versions may carry behaviour changes.

## [Unreleased]

### Added

- **`doctor` checks the source's `max_slot_wal_keep_size` against
  `watchdog.maxRetainedWalMb`**, and `watch` prints the cap once at start. Past the
  cap Postgres drops the slot (`wal_status=lost`, no resume), so a watchdog limit
  at or above it can never fire first. The check reads the live `pg_settings`
  value (-1 = unlimited; none before PG13), samples `pg_current_wal_lsn()` twice
  a few seconds apart plus the `pg_stat_wal` average since its last reset (PG14+),
  and prints how long a stalled subscriber needs to reach the cap and the watchdog
  limit at the higher of the two rates. It warns when the watchdog limit is at or
  above the cap, with the fix: set `watchdog.maxRetainedWalMb` below the cap (the
  warning suggests 75%) or raise the cap where the platform allows. Postgres
  defaults to -1; Supabase's Postgres image sets 512 MB and the docs name about
  512 MB under the Free Plan WAL heading, under pgmig's 2048 MB watchdog default.
  Whether a paid-plan project keeps 512 MB was not checked, so the value is read,
  never assumed. Live-checked on PG 15 to 19. (work-pgmig#36)
- **`doctor` warns, and `watch` prints once, when a PG18+ source sets
  `idle_replication_slot_timeout`.** PG18 invalidates a replication slot that
  has been inactive (not used by a replication connection) for longer than the
  timeout, at the next checkpoint, whatever the slot retains and independently of
  `max_slot_wal_keep_size`; the default is 0 (disabled), the unit is seconds,
  and it does not apply to slots that do not reserve WAL or to slots synced onto
  a standby (https://www.postgresql.org/docs/18/runtime-config-replication.html).
  On a PG 18.7 scratch server an idle logical slot read `wal_status=lost`,
  `invalidation_reason=idle_timeout` after a checkpoint past a 2 s timeout, and a
  streamed slot stayed `reserved`. The value is read from `pg_settings` by name,
  so PG13-17 (no such parameter) return no row instead of raising; checked live
  on PG 17 and 18. (work-pgmig#39)
- **`cutover --with-auth-data`** (also `run --through cutover --with-auth-data`):
  after the lag drain and sequence resync, dumps the source's `auth` rows
  (`auth.schema_migrations` excluded) and, in one transaction on the target,
  empties its auth tables under `session_replication_role = replica` and loads
  them, then drops the subscription. A failed reload commits nothing and leaves
  the subscription for a re-run. Rows Auth writes between bootstrap and cutover
  were previously lost.
- **`doctor` sizes the source's lock table for `bootstrap`'s `pg_dump`**
  (work-pgmig#37). `pg_dump` opens one transaction and takes an `ACCESS SHARE`
  lock on every plain and partitioned table it dumps (indexes, TOAST tables,
  sequences, views, matviews and foreign tables are not in its `LOCK TABLE`
  list: `pg_dump.c` `getTables`, the same relkind test in REL_14 to REL_18). A
  PG 15 source server also keeps a lock on each view and matview, whichever
  `pg_dump` major runs (it is the lock `pg_get_viewdef()` leaves behind on 15;
  16 and later servers leave none), and `doctor` counts them from the source's
  `server_version_num`. Plus about 153 system-catalog locks of its own, all
  held to the end;
  past `max_locks_per_transaction x (MaxBackends + max_prepared_transactions)`
  the dump fails with SQLSTATE 53200. The source section now reports the demand
  against that capacity with the target check's levels (warn from 50%, fail at
  100%) and remedy: raise the GUC and restart, or dump in batches by hand,
  because `bootstrap` has no schema-batch option. Measured on PG 17.12 with 2,752
  nominal entries, `pg_dump` ran to 4,800 tables and failed at 4,900: the
  figure is the nominal limit, and the message says the server can hold more,
  unguaranteed. `doctor --all-schemas` (new, same meaning as
  `bootstrap --all-schemas`) puts a Supabase source's managed schemas, about a
  hundred tables, into the count and into the target-side lock and collation
  checks; without it only the app schemas are counted, as `bootstrap` dumps them
  by default. The batch advice now says `bootstrap` dumps every app schema, plus
  the managed ones with `--all-schemas`, as the README does. (work-pgmig#41,
  #42)
- **`doctor` compares the C library of source and target.** A musl target
  (`postgres:*-alpine`) reports `datcollate en_US.utf8` but musl's `strcoll` is
  `strcmp`, so it sorts text by codepoint, which the default-locale line
  (names only) could not see. The check reads the platform triple in
  `version()` (`...-linux-musl` against `...-linux-gnu`) and probes
  `'a' < 'B'` under the default collation (false on `postgres:17-alpine`, true
  on `postgres:17-bookworm`); it warns when the libraries differ and a libc
  locale other than C/POSIX/C.UTF-8 is the default on either side, or when the
  same locale name gives two different orders.
- **`doctor` checks the source's network restrictions** against the target's
  outbound address (Supabase source, valid access token): the target db host's
  AAAA against the source's IPv6 list, with the `--append` command when it is
  missing; with the IPv4 add-on on the source, how to read the target's IPv4
  address. A blocked target hangs `CREATE SUBSCRIPTION` instead of failing.

- **`upgrade verify --integrity`**: post-upgrade integrity gate, read-only on
  the upgraded cluster. Six checks, each `OK` / `WARN` / `FAIL` / `NOT RUN`:
  amcheck (`bt_index_check` with `heapallindexed` on every user btree index,
  time-bounded with progress; `--heap` adds `verify_heapam` with TOAST checks;
  never creates the extension unless `--install-amcheck`), owned sequences
  behind their column's max, invalid indexes, collation version mismatches,
  server-log corruption signatures (XX000/XX001/XX002, missing and unexpected
  TOAST chunks, `uncommitted xmin`, invalid pages, zero-page indexes), and a
  timestamped `age(datfrozenxid)` record in `--out-dir` that a re-run 24 h
  later compares. Only `FAIL` exits 1. With the gate on, a reconcile that dies
  reading a damaged row no longer hides the gate; verify still fails.

- **`upgrade verify` ends with a per-table summary**: one row per table (OK,
  DIFF with the mismatched-bucket count, or MISSING on the upgraded cluster)
  and the reconcile report path, printed before the verdict. The JSON report in
  `--out-dir` is lost when verify runs in a `docker run --rm` container with no
  mounted volume; the summary stays in the container log. The README now says
  to mount `--out-dir`.
- **`upgrade doctor` carry-over warnings** (warn only, never a blocker): a
  collation record with a REINDEX plan (indexes whose key columns use a
  libc/ICU collation other than C/POSIX, with sizes; `pg_upgrade` reuses index
  files as-is), lock-table headroom (relations per database against
  `max_locks_per_transaction x (max_connections + max_prepared_transactions)`,
  warn at 50%), freeze debt (`age(datfrozenxid)` / `mxid_age(datminmxid)` past
  the autovacuum limits, with the oldest tables) and the hot-standby parameters
  when physical replicas stream from the source.

### Changed

- **`watchdog.maxRetainedWalMb` is derived from the source when unset.** The key
  no longer has a schema default. Unset, the watchdog limit is 75% of the source's
  live `max_slot_wal_keep_size` when that is finite (384 MB for Supabase's 512 MB),
  so the watchdog fires before Postgres drops the slot; with `-1` (unlimited), an
  unreadable setting or PG < 13 it stays 2048 MB. A value you set always wins and
  is warned about when it is at or above the cap, which includes
  `maxRetainedWalMb: 2048` copied from an older example config: delete the key to
  get the derived limit. `doctor` and `watch` say where the limit came from, and
  the abort message names it. Before this, a default config warned on every
  Supabase-image source because 2048 sat above the 512 MB cap. (work-pgmig#38)

- **`replicate` refuses `replication.copyData: false` unless you pass
  `--confirm-target-aligned`** (also `run --confirm-target-aligned`). copy_data=false
  copies nothing and starts at the slot created when `replicate` runs, so a target
  that was cloned, restored or dumped from a source that kept taking writes never
  receives the commits between its load and the slot, and `replicate` and `watch`
  report nothing (only `reconcile` shows the gap). The flag asserts the target
  already equals the source with no commit landing before the slot exists, the
  drained reverse replication of RUNBOOK section 12, whose recipe now passes it.
  The refusal fires before any publication, slot or subscription is created. The
  default `copyData: true` path is unchanged. `doctor` warns on `copyData: false`.
  (work-pgmig#34)
- **`upgrade capture` runs `upgrade doctor` first.** The doctor audit of the
  source (extensions, `reg*` columns, logical slots, md5 roles) runs after the
  size guard and before the dump; a hard blocker stops the capture. New
  `--to <major>` (default 17) picks the target major and `--skip-doctor` opts
  out.
- **`replicate` refuses service-owned tables** (`auth`, `storage`, `realtime`,
  `supabase_functions`, `supabase_migrations`, `vault`) on a Supabase-shaped
  source.
- **`replicate` refuses to start while another subscription's initial-copy
  slot (`pg_<oid>_sync_<oid>_<sysid>`) is on the source**: two new targets
  copying at once can collide on the slot name. `doctor` names such slots
  instead of calling them a competing CDC consumer.
- **`replicate` keeps the source password out of the target's logs**: `CREATE
  SUBSCRIPTION` runs on one reserved session after `SET log_statement = 'none'`.
- **The cross-schema FK premise is corrected.** Replicated rows skip FK checks
  on the subscriber (apply and initial-copy workers run with
  `session_replication_role = replica`; integration tier, 15 -> 17), so auth
  rows are no longer a pre-copy requirement. `doctor`'s fix line points auth
  deps at `cutover --with-auth-data` and other schemas at a dump/restore inside
  the write stop; `bootstrap --with-auth-data` warns that it copies a snapshot.
- **`upgrade doctor` splits the downtime estimate in two.** The client-visible
  window (data-upgrade copy at `--copy-mb-per-sec`, default 100 MB/s, plus the
  fixed overhead) is reported apart from the post-upgrade tail, which is sized at
  the new `--tail-mbit-per-sec` (default 100 Mbit/s, ~80 s per GB) and is not
  added to the window. The 2026-11-09 in-place runs measured the stage nearly
  flat in size and the tail at ~80 s per GB.
- Integration tier: source/target images selectable with `PGMIG_SOURCE_IMAGE` /
  `PGMIG_TARGET_IMAGE`; the target logs DDL so the password check cannot pass
  vacuously. New local tier `test/cutover-auth.integration.test.ts` (needs the
  pg clients).

### Fixed

- **`watch` reads the subscription error counters on PG19 and says when it
  cannot.** `pg_stat_subscription_stats.sync_error_count` was renamed
  `sync_table_error_count` in PG19 (postgres commit 3edaf29; `sync_seq_error_count`
  is new), and the read sat in a bare `catch`, so on PG19 the error-loop warning
  vanished with no trace and the `apply_error_count` read went with it. The
  columns are now looked up in the catalog once and the query uses the ones that
  exist (`sync_error_count` on PG15 to PG18, `sync_table_error_count` on PG19).
  A failed read logs one warning per run, and a target below PG15 logs one detail
  line. The warning no longer says "both rising" when either counter rose.
  (work-pgmig#36)
- **`upgrade doctor` and `upgrade capture` no longer crash on a PG13 or PG14
  source** with `column "datlocprovider" does not exist`: the ltree reindex check
  named a `pg_database` column that exists only from PG15, so the audit died at
  "post-upgrade surfacing" before the collation, lock-table, freeze and standby
  checks ran. It now reads the provider through `to_jsonb(pg_database)` (libc
  where the column is absent: before 15 only libc could be a database default).
  The stored-generated-column check also returned nothing on PG13/14, because
  there the function dependency hangs off the column and not off its
  `pg_attrdef` (PG15+); it now matches both, so a column over a function
  altered to STABLE after creation is reported as the restore blocker it is
  ("generation expression is not immutable", reproduced PG14 -> PG17). A
  `TEST_PRE15_DB_URLS` live test runs the doctor, `upgrade verify` and the
  integrity gate against real PG13/14 servers (PG15+ as control).
- **`replication.copyData: false` no longer loses commits silently.** A target
  restored or cloned from a live source and then attached with copy_data=false
  missed every transaction committed between the clone instant and the slot's
  creation, with no error from `replicate` or `watch` (live Postgres 16 test:
  the commit made after the clone never arrived and only `reconcile` failed).
  See Changed for the refusal and the `--confirm-target-aligned` assertion.
- **`watch` no longer reads a subscription worker's pid as "connected".** When
  the source's network restrictions block the target, the worker keeps its pid
  while the source has no walsender on the slot and no rows arrive
  (supabase-lab replica-routing RR12d). `watch` now warns after two polls with a
  worker on the target and an inactive slot on the source, and points at the
  source's network restrictions.

## [0.4.0] - 2026-07-29

### Added

- **`pgmig upgrade` command group** (also aliased `pgupgrade` and nested as
  `rehearse upgrade`): Postgres major-version upgrade rehearsal for the
  pg_upgrade path. Four subcommands, none requiring a migrate.config.yaml:
  - `upgrade doctor` - read-only, source-only readiness audit: extension
    inventory with deprecated-on-target warnings, `reg*`-typed user columns
    (OID-safety), md5-password roles, per-upgrade checklist, and a downtime
    estimate grounded in measured disk-copy throughput + fixed platform
    overhead.
  - `upgrade capture` - logical snapshot (roles + schema + data, plus the auth
    schema and its row data as separate deferred-FK dumps) with a
    self-describing manifest.json. Size-guarded (--max-gb/--force).
  - `upgrade lab` - Docker lab that times REAL `pg_upgrade --link` runs on
    production-like data: restores a capture (or seeds a fixture schema to
    --seed-gib), snapshots the datadir, runs N timed upgrades, then
    extrapolates a production downtime window. Two image flavors: PGDG
    dual-major (contrib-only) and a nix-store-merged supabase/postgres image
    that carries the full platform extension set on BOTH majors, so
    `pg_upgrade --check` exercises the exact extension-availability behavior
    of the managed upgrade. Lab containers bind 127.0.0.1 only (trust-auth
    pg_hba is lab-local).
  - `upgrade verify` - proves the upgraded cluster is data-identical to the
    pristine pre-upgrade copy by reusing the migration engine's
    chunked-checksum reconcile verbatim, plus extension-version diff, auth
    row-count sanity, and md5-role checks.
- Migration `doctor` gains four warnings: **STORED generated columns** on
  replicated tables (recomputed per-row by the subscriber; the measured
  initial-copy throughput killer, ~7x slower with a STORED tsvector), **active
  `cron.job` entries** (pause at the watermark; nothing on the target until
  cutover), **vault/pgsodium root key** not carried by a manual dump/restore
  (copy it while the source is still ACTIVE), and a **local pg_dump older
  than the source server major** (fails with a GSSAPI negotiation error).
  New pure helpers `parsePgMajor` / `guessLocalPgDumpMajor` (unit-tested).
- `nonEmptyEnv()` helper: empty-string environment variables now mean "unset"
  everywhere (loadSecrets and `upgrade verify`), so `VAR=` placeholders fail
  required fields with 'Required' instead of a misleading 'Invalid URL'.

- `doctor` now diffs `extversion` (not just presence) for every extension installed on
  both source and target, and warns when the versions differ with the exact
  `ALTER EXTENSION <name> UPDATE` remediation. A handful of extensions
  (`pg_net`, `wrappers`, `pg_cron`, `pg_repack`) have a documented history of
  breaking on a version jump - either a binary/catalog mismatch that crashes
  background workers until the `UPDATE` is run, or gaps in their own upgrade
  path between some versions - so those get an extra risk note. New pure
  helpers `diffExtensionVersions` / `extensionRiskNote` in `src/steps/doctor.ts`
  (unit-tested).
- `doctor` and `preflight` now list any **logical replication slot on the
  source that isn't pgmig's own** and warn about it before touching
  anything. A slot from an unrelated CDC/replication consumer (e.g. another
  ETL or sync tool) can hold WAL retention hostage and interact
  unpredictably with a migration if it's discovered mid-run instead of ahead
  of time. New shared helper `checkForeignReplicationSlots` /
  `foreignLogicalSlots` in `src/steps/checks.ts` (unit-tested; also exercised
  against a real Postgres pair with an injected foreign slot).
- `bootstrap --with-auth-data` runs the `auth.users` FK pre-step in the same
  pass: dumps the auth-schema ROW data (`pg_dump --data-only --schema=auth`) and
  restores it with `session_replication_role = replica` so FK triggers are
  deferred during the load. Previously this was a manual `supabase db dump` step
  the operator had to run between `bootstrap` and `replicate`. Preview-gated like
  the rest of `bootstrap` (no-op without `--confirm`). New pure argv builders
  `dumpAuthDataCmd` / `restoreAuthDataCmd` (unit-tested).

### Changed

- `doctor` now **validates** `SUPABASE_ACCESS_TOKEN` against the Management API
  (`GET /v1/organizations`) instead of only checking it is present. An
  expired/revoked PAT previously showed a green `config-sync available` tick and
  only failed later at the first Management-API call; it now reports a warning
  (HTTP 401 - expired/revoked, with the token-refresh URL). Non-fatal by design
  (pure-PG migrations never need the token). New pure helper `checkAccessToken`
  in `src/steps/doctor.ts` + `MgmtApi.validateToken()` (both unit-tested).
- README restructured as a beginner-oriented single entry point: three-path
  decision table, prerequisites with exact check commands, env-var table with
  where-to-find-each-value guidance, quick starts for the migration pipeline
  and the upgrade rehearsal, a full command reference with copy-paste
  examples, a troubleshooting table, and the safety model. RUNBOOK synced
  with cli.ts (including the reconcile-before-cutover phase order);
  MIGRATION-SCOPE gains a 'region move is not data residency' section, a
  read-replica stopgap note, and an operational safety-net checklist;
  GUIDED-MIGRATION references the new doctor warnings.

## [0.3.0] - 2026-07-03

### Changed

- **Project renamed `pgshift` -> `pgmig`** across the binary, `package.json`
  name/bin, docs, and the skill. The GitHub repo moved to
  `github.com/erfianugrah/pgmig` (the old URL redirects). Runtime state/log
  filenames follow suit (`.pgmig-sandbox.json`, `logs/pgmig-<cmd>-<ts>.log`).
  No CLI-flag or config-schema changes beyond the command name itself.
- Replication is now **direct-only, enforced in code** (was: doctor advisory).
  `replicate` hard-errors before `CREATE SUBSCRIPTION` if the effective
  replication CONNECTION (`SOURCE_REPLICATION_URL`, else `SOURCE_DB_URL`)
  resolves to a Supavisor pooler host - the pooler cannot stream logical
  replication WAL, so a subscription pointed at one silently never syncs. New
  pure guard `assertDirectReplicationConn()` in `src/db.ts` (unit-tested).
- `doctor` now **FAILs** (was: warned) when `SOURCE_DB_URL` is a pooler and
  `SOURCE_REPLICATION_URL` is unset - that config would send `CREATE
  SUBSCRIPTION` to the pooler. The failure message points at both fixes: set
  `SOURCE_REPLICATION_URL` to the direct host, or enable the source's IPv4
  add-on and use the direct host as `SOURCE_DB_URL`.
- Docs (README + skill) reframed: the recommended answer for a non-IPv6 runner
  is the **IPv4 add-on** (or running from an IPv6-capable host). The
  pooler-split via `SOURCE_REPLICATION_URL` is documented as a last-resort
  fallback, with the clarification that it does NOT route WAL through the pooler
  (replication stays direct; the pooler only fronts pgmig's own
  admin/seed/reconcile queries).

## [0.2.0] - 2026-07-01

First tagged release. Two migration tracks, at two maturity levels.

### Postgres -> Postgres / Supabase (stable, production-usable)

- Near-zero-downtime migration over native logical replication: `doctor`,
  `bootstrap`, `preflight`, `replicate`, `watch`, `reconcile`, `cutover`,
  `verify`, `teardown`, plus Supabase wrappers (`config-sync`, `provision`,
  `claim`) and `sandbox` / `run` / `status`.
- `bootstrap` automates the non-replicated pre-step (extensions -> roles ->
  schema) via the system `pg_dumpall`/`pg_dump`/`psql`, Supabase-aware (filters
  the managed schemas/roles and the event-trigger restore trap).
- Safety gates proven to FIRE in CI, not just exist: WAL-bloat watchdog abort,
  cutover-refuses-under-writes lag-drain guard, concurrent-write reconcile with
  an inflight-loss ledger check.
- Byte-exact `row::text` checksum reconcile with a per-table `hashColumns` pin.
- Direct-vs-pooler (IPv6 trap) split via `SOURCE_REPLICATION_URL`, classified
  and validated by `doctor`.

### MySQL and SQL Server / Azure SQL -> Postgres (beta, runnable with eyes open)

- Heterogeneous data plane over Debezium Server's no-Kafka JDBC sink
  (`DebeziumEngine`), forking on `cfg.source.engine`. Full lifecycle
  harness-verified end-to-end in CI against real MySQL 8.2 and SQL Server 2022
  (Developer, CDC) + Debezium 3.6.3.Final + Postgres 16.
- `pgmig translate` drafts the source-DDL -> Postgres-DDL with a human
  sign-off gate; cutover is blocked until the drafted schema is ratified.
- Cross-engine `reconcile` (count + portable per-column aggregates) with the
  byte-exact-hash downgrade logged loudly.
- Engine-aware write-stop cutover gate: MySQL binlog position / SQL Server CDC
  `max_lsn`.
- `pgmig guide <engine>` + live `doctor` engine-prep playbooks (KB-driven,
  provenance-stamped, drift-checked).

### Added

- Retention watchdog in the Debezium `watch()`: warns at
  `watchdog.retentionWarnFraction` (default 0.8) of the source change-log window
  and hard-aborts at 1.0, reading `@@binlog_expire_logs_seconds` (MySQL) or the
  CDC cleanup retention from `msdb.dbo.cdc_jobs` (SQL Server). The CDC analogue
  of the native WAL watchdog; a probe failure degrades to a no-op.
- Azure SQL Database tier gate: `sqlserver.azure_tier`, a fail-severity
  source-prep check `doctor` runs live, blocks Basic/S0/S1/S2 (CDC needs vCore
  or DTU S3+) before connector start. Uses `DATABASEPROPERTYEX` so it compiles
  on every SQL Server edition and no-ops off Azure.
- Real-cloud rehearsal harness `test/heterogeneous/rehearse-cloud.ts`: drives the
  real engine (`translate --apply` -> `replicate` -> `watch` -> `reconcile` ->
  `teardown`) against a live cloud source (Azure SQL / RDS MySQL) + real Postgres
  target, loading config + secrets like the CLI. Never stops source writes, never
  cuts over. Azure SQL / RDS MySQL source-prep + connectivity notes in
  `docs/GUIDED-MIGRATION.md` §8b.

### Changed

- Debezium runtime re-pinned `3.6.0.Beta2` -> `3.6.0.CR1` -> `3.6.3.Final` now that a matched
  server-image + JDBC-sink jar pair ships at Final. Still pre-GA
  (`DEBEZIUM_RUNTIME_GA=false`); `3.6.0.Final` remains unscheduled.

### Known limitations

- Heterogeneous reconcile is count + portable aggregates, not a byte-exact row
  hash (a length-preserving text edit is invisible to it).
- Debezium is pinned to a pre-release; the JDBC sink gives weaker delivery
  guarantees than Kafka Connect, so pgmig's reconcile + fail-closed cutover
  are load-bearing regardless of GA status.
- Schema translation never auto-applies; cutover is gated on human sign-off.

[0.3.0]: https://github.com/erfianugrah/pgmig/releases/tag/v0.3.0
[0.2.0]: https://github.com/erfianugrah/pgmig/releases/tag/v0.2.0
