# Moving a project through a new project: seeded replication, Storage copy, CDC handover

Status: DESIGN. Nothing in this document is implemented, except the `doctor` read of
`max_slot_wal_keep_size` against the watchdog limit (work-pgmig#36, 93275d8; the paid-plan default,
U7, is still unverified, and the watchdog default is work-pgmig#38). Written 2026-12-03 against the
pgmig tree at 73e345f. Every fact is tagged with where it came from; every step that
depends on platform behaviour nobody has measured carries a `U<n>` tag and is collected
in "Unverified assumptions" at the end. Postgres facts were checked against the PostgreSQL
documentation mirror, which is the PG 19 "current" tree; the version gates that matter for
Supabase (PG 15 and 17) are called out where they apply.

## 1. Problem

Large projects move to a new Supabase project instead of upgrading or resizing in place.
Reasons seen in practice: a major-version upgrade whose write-stop window the customer cannot
take, a region or tier change, or a database too large for the in-place path to be rehearsable.
The new project comes from one of two sources:

- a Restore to a New Project clone (R2NP): a physical copy of the source at a backup or PITR
  instant, same region, Dashboard only (S1, L3);
- a fresh project loaded by pgmig's logical initial copy (`replicate` with `copy_data = true`),
  which is what the code does today.

At 16 TiB the second source is the problem. The initial COPY is the slow part of a logical
setup (P2 says so about `pg_createsubscriber`), and the repo's own rehearsal numbers
(`src/steps/doctor.ts`, STORED generated columns note) are about 80 MiB/s without and 11 MiB/s
with a STORED tsvector. Derived, not measured at this size: 16 TiB is about 2.4 days at 80 MiB/s
and about 17.6 days at 11 MiB/s, and the slot retains WAL for the whole copy. The default
`watchdog.maxRetainedWalMb` of 2048 aborts `watch` once the slot holds 2 GiB (`src/config.ts`,
`src/steps/watch.ts`), so a copy that long needs that limit, and the source's disk, sized to
match. A physical clone removes the copy and leaves a delta to replicate.

What a database copy, physical or logical, does not carry:

| Item | Status after R2NP | Source |
|---|---|---|
| Storage object bytes | not copied; the `storage.objects` rows arrive, the bytes stay under the source project's backing keys. GET answers `NoSuchKey`; deleting the source project breaks every old file on the clone | S1, L1 |
| Downstream logical consumers (Airbyte, PeerDB, ClickPipes, Debezium, Fivetran, Pipelines, ...) | their slots live on the source; a base backup copies `pg_replslot` as an empty directory, so the clone has none | P4, S2 |
| Project config: Auth settings, API keys, JWT secret, Realtime settings, Data API exposed schemas, project settings (read replicas, log drains, add-ons), Edge Functions and secrets | not copied | S1, L1 |
| Project ref, hostnames, API keys | new | L1 |
| `pg_cron` / `pg_net` / wrapper jobs | copied and active; they fired at the first matching tick, six minutes after the clone came up | S1, L1 |
| Compute size, disk attributes, SSL enforcement, network restrictions | copied | S1 |
| Auth users, Vault root key | copied (as of the restore instant) | S1 |

Non-goals: automating the Dashboard restore (no API creates the copy, L3), org-level data
(`docs/MIGRATION-SCOPE.md` section D), non-Supabase targets, replacing `cutover`. Reverse
replication for rollback already exists (`docs/RUNBOOK.md` section 12) and is reused as is.

## 2. What the code does today

Read for this document: `src/steps/replicate.ts`, `watch.ts`, `cutover.ts`, `teardown.ts`,
`status.ts`, `checks.ts`, `doctor.ts`, `preflight.ts`, `config-sync.ts`, `cli-wrappers.ts`,
`src/mgmt.ts`, `src/config.ts`, `src/engine/*`.

- `replicate()` creates the publication, then creates the slot with
  `pg_create_logical_replication_slot(slot, 'pgoutput')` at the moment it runs, then
  `CREATE SUBSCRIPTION ... WITH (copy_data = <cfg.replication.copyData>, create_slot = false,
  slot_name = ...)`. It refuses service-owned schemas (`SERVICE_OWNED_SCHEMAS`) and another
  target's in-flight tablesync slots (`syncSlotConflict`).
- `copyData: false` was accepted until work-pgmig#34, which made `replicate` refuse it unless
  `--confirm-target-aligned` asserts alignment (`src/steps/copy-data-guard.ts`); the paragraph
  below is the hazard that change closes for the unseeded case. Combined with the slot being created at `replicate`
  time it is only safe when the target already equals the source at that exact instant. The
  reverse-replication recipe in RUNBOOK section 12 meets that condition because lag was drained
  first. A clone restored from a live source does not: every transaction between the clone's
  instant and the slot's consistent point is never replicated. This is the silent-gap hazard
  the seeded mode has to close (section 5.1); until it exists, `replicate` should refuse
  `copyData: false` without proof of alignment.
- `watch()` polls `pg_subscription_rel` until every table is `r`, with the WAL watchdog and
  `wal_status = lost` detection.
- `cutover()` gates on `r`, drains `confirmed_flush_lsn` lag to 0, re-syncs sequences owned by
  replicated tables, optionally reloads auth rows (`--with-auth-data`), then
  `DISABLE`, `SET (slot_name = NONE)`, `DROP SUBSCRIPTION`. It never repoints the app.
- `checkForeignReplicationSlots` (`src/steps/checks.ts`, called by `doctor` and `preflight`)
  lists logical slots that are not ours and warns. It selects only `slot_name, plugin, active`,
  names Artie, ClickPipes, PeerDB and Debezium in the message, and has no gate and no
  per-consumer instructions.
- `config-sync` runs one sweep in the fixed order of `SECTIONS`: auth, realtime, dbPooler,
  dbPostgres, postgrest, storage, sslEnforcement, networkRestrictions, then project secrets,
  third-party auth, SSO. There is no notion of phase.
- `storage <localDir>` (`src/steps/cli-wrappers.ts`) pushes a local directory with
  `supabase storage cp ... -r --experimental`. It does not read the source, has no state, and
  creates missing buckets private (RUNBOOK section 10).
- `MgmtApi` has no Storage, api-keys, custom-hostname or S3 calls.

## 3. Verified facts this design rests on

Source tags: `S<n>` Supabase docs, `P<n>` PostgreSQL docs, `L<n>` the author's published
measurements (supabase-lab runs, cited by page), `D` Debezium docs. URLs at the end.

| # | Fact | Source |
|---|---|---|
| F1 | R2NP is a binary restore from a physical backup or PITR instant, paid plans with physical backups, same region. Cron, `pg_net` and wrapper jobs start as soon as it completes with no way to pause them | S1 |
| F2 | No Management API route creates the copy (OpenAPI v1 115 paths, none mentions clone; the Dashboard clone route answers a PAT with 401) | L3 |
| F3 | PITR archives WAL every two minutes by default, so worst-case RPO is two minutes; the tooling is WAL-G | S2 |
| F4 | An in-place restore requires dropping subscriptions and slots first and recreating them after; only the Realtime slot is exempt. An in-place major upgrade requires logical slots dropped | S2, S3 |
| F5 | `BASE_BACKUP` copies `pg_replslot` as an empty directory, so a file-level physical copy never carries slots. Whether WAL-G does the same is not documented in the pages read (U5) | P4 |
| F6 | `pg_createsubscriber` is Postgres's own physical-to-logical converter: it creates the slot on the publisher, uses the slot's LSN as `recovery_target_lsn` for the standby and as the subscription start point, creates the subscription with no data copy, and sets progress with `pg_replication_origin_advance()`; the docs say this "guarantees that no transaction will be lost". It must run at the target server, needs the same system identifier, and wants `max_slot_wal_keep_size = -1` on the publisher | P2 |
| F7 | `CREATE SUBSCRIPTION` options `connect`, `create_slot`, `slot_name`, `enabled`, `copy_data`; `connect = false` forces `copy_data`, `create_slot`, `enabled` false and subscribes no tables | P1 |
| F8 | `pg_create_logical_replication_slot(name, plugin [, temporary, twophase, failover])` returns `(slot_name, lsn)`. The SQL function has the same effect as `CREATE_REPLICATION_SLOT ... LOGICAL`; snapshot export (`EXPORT_SNAPSHOT`, the default there) exists only on the replication-protocol command | P3, P4 |
| F9 | `pg_replication_origin_advance(node_name, lsn)`: "primarily useful for setting up the initial location ... careless use ... can lead to inconsistently replicated data" | P3 |
| F10 | A logical slot's position is persisted only at checkpoint; after a crash it can return to an earlier LSN and changes are re-sent; replication origins exist to make the consumer skip them | P7, P10 |
| F11 | Logical replication does not replicate DDL, large objects, or (up to PG 18) sequence values; additive subscriber-side changes first avoid intermittent errors | P8 |
| F12 | `max_slot_wal_keep_size` default is -1 in Postgres. Supabase documents "by default ... about 512 MB" under the Free Plan WAL heading; the setting is CLI-only with no restart (`--config max_slot_wal_keep_size=4GB`); limits are enforced at checkpoint | P6, S4, S5 |
| F13 | Replication slot and WAL sender caps per compute: 5 on Micro, Small, Medium; 8 Large; 24 XL; 80 from 2XL (the lab read 10 on Micro and Small, L4, a mismatch with the docs table) | S6, L4 |
| F14 | Supabase manual replication: direct connection only, IPv4 add-on if the consumer lacks IPv6, `postgres` user below PG 17 (a `REPLICATION` role from PG 17), XL compute or larger recommended | S15 |
| F15 | S3 endpoint: `https://<ref>.supabase.co/storage/v1/s3`, direct host `https://<ref>.storage.supabase.co/storage/v1/s3` recommended for large files; access keys bypass RLS and are server-side only; session-token form is `access_key_id = project ref`, secret = anon key, session token = JWT | S7, S8 |
| F16 | S3 compat: PutObject, GetObject, HeadObject, ListObjectsV2, multipart, CopyObject (same project) implemented; system metadata Content-Type, Cache-Control, Content-Disposition, Content-Encoding, Content-Language, Expires; no ACL, tagging, object lock, SSE; `Content-MD5` and checksum headers unsupported; versioning semantics unsupported on S3 | S7, S12 |
| F17 | S3 key classes measured 2026-10-10 on Storage 1.80.2: 18 of 40 test keys round-trip; 19 answered `400 InvalidKey` on PutObject (`%`, `#`, `~`, brackets, braces, `^`, the pipe character, backtick, `<>`, `"`, `\`, tab, every non-ASCII key tried); 3 answered `403` (`//`, `.` and `..` segments) | L2 |
| F18 | Storage schema: `buckets` (public, file_size_limit, allowed_mime_types, versioning_status, lifecycle_configuration), `objects` (name, metadata jsonb, version, owner_id, archived_at, is_delete_marker, is_versioned); the schema is queryable and changes should go through the Storage API; the API copy and move cap is 5 GB; the file size ceiling is 500 GB on paid plans | S9, S10, S11 |
| F19 | The read path appears to key the backing file by bucket, name and `storage.objects.version`; a SQL delete leaves the backing file | L2 (inference) |
| F20 | Multipart upload with 128 parts: per-part ETags equal the part MD5, resume via ListMultipartUploads and ListParts works, final ETag has the AWS `-N` form on managed | L5 |
| F21 | Custom domain: one per project, subdomain only, CNAME only; "migrate from one Supabase project to another" is a stated use; certificate issuance can take up to 30 minutes; activating it changes the SAML EntityID and OAuth callback URLs; keep the old URL working and add the new callback beside it | S13 |
| F22 | Egress is billed for Storage; listed overage $0.09 per GB uncached, $0.03 cached, quota per plan | S14 |
| F23 | Debezium's documented PostgreSQL upgrade procedure: stop writers, wait for the connector's flushed LSN to reach the slot, stop the connector, drop the slot, upgrade, create the new slot by hand before writes resume, rename the connector, set `slot.name`, set `snapshot.mode = no_data`. A new slot cannot serve the old offset and the connector then silently skips to the current position | D |
| F24 | A primary-issued token validates against a standby's API once the primary's issuer is registered as third-party auth (200; `PGRST301` for about 30 s the first time) | L4 |

## 4. Unverified assumptions

Collected here so the lab plan (section 11) can retire them. Each is referenced inline as
`(U<n>)`.

| # | Assumption | What would settle it |
|---|---|---|
| U1 | The `postgres` role on a managed project may `EXECUTE` `pg_replication_origin_advance` and `pg_replication_origin_create`. `pg_createsubscriber`'s docs list the privilege as a prerequisite, so it is grantable, but whether Supabase grants it is not documented | call it on a throwaway project |
| U2 | `CREATE SUBSCRIPTION ... WITH (connect = true, create_slot = false, slot_name = ..., copy_data = false, enabled = false)` followed by `ALTER SUBSCRIPTION ... ENABLE` works as the managed `postgres` role, and subscribed tables enter `pg_subscription_rel` as `r` | same |
| U3 | The clone is exactly the set of transactions committed up to the chosen PITR instant (a commit-time prefix of the source's WAL), and the Dashboard selector's granularity (seconds or minutes) and time zone handling | clone with markers at known commit times; read the selector |
| U4 | What a `postgres` connection on a fresh clone can learn about its recovery end: `pg_control_checkpoint()` (`redo_lsn`, `timeline_id`, `prev_timeline_id`), `pg_control_recovery()` (`backup_start_lsn`, `backup_end_lsn`, `min_recovery_end_lsn`; likely zeroed after promotion), Postgres log lines in Logs Explorer ("redo done at", "selected new timeline ID"; depends on log level), or the platform's own backup metadata | query all of these on a clone |
| U5 | WAL-G's restore leaves no logical slots on the clone (F5 covers file-level base backups only) | `select * from pg_replication_slots` on a clone of a source that has one |
| U6 | The R2NP flow runs with a logical slot present on the source: it neither refuses nor drops it (F4 is about in-place restore) | clone a source that holds a slot; check the slot afterwards |
| U7 | Default `max_slot_wal_keep_size` on paid plans (S4's 512 MB sits under the Free Plan heading), and that `postgres-config update` applies it without restart on every compute size | `show max_slot_wal_keep_size` on Pro and Team; apply and re-read |
| U8 | `cron.alter_job(job_id, active := false)` works as `postgres` on a clone, and the first tick is the only race (cron supports sub-minute schedules) | run it on a clone |
| U9 | pg_net's pending-request queue is copied into the clone and the clone's worker sends those rows again. Table name varies by pg_net version | clone a source with a queued request |
| U10 | HEAD, GET and ListObjectsV2 behaviour for a clone row whose bytes are absent (GET is measured as 404 in the body, HTTP 400; HEAD and List were not recorded) | probe on a clone |
| U11 | A PutObject onto an existing `storage.objects` row preserves or rewrites `owner_id`, `created_at`, `user_metadata`, `metadata`, and assigns a new `version` | before/after row diff on a clone |
| U12 | The S3 endpoint stores `x-amz-meta-*` user metadata and maps it to `user_metadata` (the compat table lists only system metadata) | PutObject with metadata, read the row |
| U13 | Per-project S3 request-rate and concurrency limits, and the load a high request rate puts on both projects' databases (Storage keeps its metadata in the project database, S9) | ramped copy with DB metrics |
| U14 | Whether same-region S3 reads by a client count as billable egress (F22 says egress is incurred by Storage; the same-region case is not stated) | one measured GB on a throwaway project |
| U15 | The new-format `sb_secret_...` keys work in the S3 session-token form; dashboard S3 access keys can be created by API (the lab found no route) | try both |
| U16 | Whether pre-existing objects with keys outside the 18-key class (F17) can be written to a new project by any route: S3 refuses them, the REST upload status for them was not recorded | upload a non-ASCII key by REST |
| U17 | The same custom hostname can be attached to the target while it is still active on the source; time from `domains create` to active | lab with a spare hostname |
| U18 | Per-vendor behaviour (Airbyte, PeerDB, ClickPipes, Fivetran, Estuary, Artie): default slot names, whether the tool adopts a pre-created slot on a new connection without a resync. Only Debezium is documented (F23) | each vendor's docs plus a trial |
| U19 | Supabase Pipelines on a moved project: the docs say a lost main slot with "Recreate slot" enabled rebuilds all replicated tables; whether a pipeline can be pointed at another project is not stated | Pipelines docs and a trial |
| U20 | Output plugins other than `pgoutput` (for example `wal2json`) can be used to create a slot on the new project (the lab ran wal2json slots on a managed project, L3, so likely) | `pg_create_logical_replication_slot('probe','wal2json',true)` on the target |
| U21 | A clone's `pg_control_system().system_identifier` equals the source's | compare on a clone |

## 5. Part A: seeded replicate

### 5.1 The alignment problem

Let X be the LSN at which the subscription starts reading. The target must satisfy:

- every transaction on a published table that committed at or before X is already in the target;
- no transaction that committed after X is in the target.

Violate the first and rows are lost for good. Violate the second and the apply worker hits
insert conflicts on rows the clone already holds and stops (the PG 19 docs count them in
`pg_stat_subscription_stats.confl_insert_exists`, P9; the release that introduced the column
was not checked); `ALTER SUBSCRIPTION ... SKIP` (P11, subscription owner only in the PG 19
text) skips a whole remote transaction at a time and needs the finish LSN from the error log.

Three facts make this non-trivial on the managed platform:

1. A slot cannot be created in the past. `pg_create_logical_replication_slot` returns the
   consistent point at creation time (F8). The slot must therefore exist before the clone's
   instant, and WAL is retained from then on.
2. The clone's instant is chosen in the Dashboard (a PITR time selector) or is the time of a
   daily backup. pgmig cannot call it (F2) and cannot name an LSN to it. `recovery_target_lsn`
   exists in Postgres (P12) but is not what the platform exposes (U3, U4).
3. The clone is not read-only. Cron and `pg_net` start immediately (F1), so it begins diverging
   from the source before anyone can attach a subscription.

What the existing tool can already do is the second half: `copy_data = false` and an origin
advance (F6, F9). The new work is producing a valid X.

### 5.2 Alignment strategies

| | S1 quiet window | S2 known recovery LSN | S3 bracketed replay |
|---|---|---|---|
| Idea | Pause writes to published tables for a few seconds. Inside the pause, create the slot (consistent point C) and pick the PITR instant T. Clone holds exactly the commits before the pause; X = C | Ask the clone for the LSN its recovery ended at, X = that LSN, with the slot created earlier than the clone instant | A marker table written every 50 ms gives an interval [X_lo, X_hi] that contains the clone's end; start at X_lo and tolerate the conflicts in the overlap |
| Exactness | exact, by construction | exact if the LSN is exact | approximate; overlap transactions conflict or are skipped one by one |
| Cost | a write pause of seconds, up to the selector's granularity (U3) | none | a marker writer and a conflict-handling loop |
| Needs | PITR on the source (a chosen instant); an app-level write stop | the platform or a log line gives the recovery end LSN (U4) | nothing from the platform |
| Status | design target | blocked on U4 | research only; not recommended |

Recommendation: implement S1 first. It needs nothing the platform has not documented except
U1 to U3, and the pause is one short event, not a cutover. Keep the state file format open to
S2 (`mode: known-lsn`, operator-supplied `startLsn`) so a platform that later exposes the LSN
needs no redesign. Drop S3 unless S1 proves unusable: its conflict handling would reproduce by
hand something Postgres does not offer, because the pages read describe counting conflicts and
skipping a transaction (P9, P11), not resolving an insert conflict.

A daily-backup restore (no PITR) cannot use S1: the clone instant is the backup's, not ours.
It can still use S2 if U4 resolves, with a slot created before that backup ran; the WAL held
is up to a day (section 5.4), which makes it a poor option. Without PITR the honest
answer is to enable PITR first (a resize to Small is required and takes the REST API down for
about 231 s on Micro to Small, L1) or use the logical copy.

### 5.3 S1 procedure

```
 source clock ----+----------+----------+----------+----------+-------->
                  t0         t1         t2         t3         t4
 app writes       running    PAUSED ---------------- PAUSED    running
 pgmig            quiesce?   create slot  wait        "resume"
                             (C returned)             printed
 PITR instant T                          T = t2 (>= C wall time, < t4)
 cron (source)    active     disabled -------------- disabled  re-enabled
```

`pgmig seed-point` (source side, read-write on the source: it creates the publication, slot
and, if asked, pauses cron). In order:

1. Preflight on the source: `wal_level = logical`, free slots (F13), `max_slot_wal_keep_size`
   versus the retention budget (section 5.4), foreign slots listed, PITR enabled and the
   earliest recovery point (`GET /v1/projects/{ref}/database/backups`, `pitr_enabled`).
2. `CREATE PUBLICATION` with the explicit table list, as `replicate()` does.
3. Operator confirms the app-level write stop for published tables. pgmig verifies it the way
   `cutover` does: `pg_current_wal_lsn()` sampled twice, plus write-shaped active backends
   (`src/steps/cutover.ts` quiesce check). With `--pause-cron`, it records every active job id
   in the state file and runs `cron.alter_job(id, active := false)` (U8). It also waits for
   pg_net's queue to drain (U9).
4. `SELECT * FROM pg_create_logical_replication_slot(slot, 'pgoutput')` returns C. Read the
   source's `clock_timestamp()` right after: t_slot.
5. Choose T from the source clock, never the operator's: T = ceil to the selector's granularity
   of (t_slot + 1 s). Print `pitr_target_unix` and the human time. The Dashboard time zone is
   shown beside it (U3).
6. Wait until the source clock passes T by one second. Then print "writes may resume" and, with
   `--pause-cron`, re-enable the jobs it disabled. Separately print the earliest time the
   restore may be requested: the restore needs WAL archived up to T, which is two minutes
   behind by default (F3).
7. Write `ledger/seed.json`: slot, C, T (unix and ISO), publication, table list, cron job ids,
   source system identifier, pgmig version, and a status of `waiting-for-restore`.

The operator then restores from the Dashboard at T. pgmig polls nothing during the restore.

`pgmig seed-attach` (target side, after the clone is `ACTIVE_HEALTHY`):

1. `clone-guard` (section 5.5) first, before anything else.
2. Refuse unless `ledger/seed.json` exists and the target is not the source. Compare the
   system identifiers (`pg_control_system()`; `pg_createsubscriber` requires a match, F6) and
   warn on a mismatch rather than refuse: a physical restore normally keeps the identifier, the
   platform may not (U21), and the alignment proof in 5.6 is the real check.
3. Check proof of alignment (section 5.6).
4. On the target:
   ```sql
   CREATE SUBSCRIPTION region_migration_sub
     CONNECTION '<direct source URL, statement_timeout=0>'
     PUBLICATION region_migration
     WITH (connect = true, create_slot = false, slot_name = 'region_migration_slot',
           copy_data = false, enabled = false);
   SELECT pg_replication_origin_advance(roname, '<C>')
     FROM pg_replication_origin
    WHERE roname = 'pg_' || (SELECT oid::text FROM pg_subscription WHERE subname = 'region_migration_sub');
   ALTER SUBSCRIPTION region_migration_sub ENABLE;
   ```
   The origin name `pg_<subscription oid>` is recalled from the Postgres source, not read in the
   pages above (the docs say only that the name "is obtained since the subscription was
   created", P2). The query looks it up and the command fails if no row is found. After the
   advance, read `pg_replication_origin_status.remote_lsn` and require it to equal C.
5. `connect = true` with `copy_data = false` subscribes every published table in state `r`
   (U2), so the existing `cutover` gate (every table `r`) and `watch` need no change.
6. Run `watch` as usual. Its "sync" phase finishes at once; the useful output is the lag.

The existing `withNoStatementTimeout`, `assertDirectReplicationConn` and the
`log_statement = 'none'` wrapper around `CREATE SUBSCRIPTION` in `replicate.ts` apply
unchanged; seeding should share that code, not copy it (extract the connection-string and
quiet-DDL part of `replicate()` into one function both call).

### 5.4 WAL retention budget

The slot holds WAL from C until the subscription attaches. Let W be the source's mean WAL
generation rate and D the time from slot creation to attach (the restore, plus the operator
steps). Retained WAL is about W x D. Illustration, not a measurement: 5 MB/s and a 6 h restore
retain about 108 GB; at the documented 512 MB default (F12, U7) the slot is `lost` after about
100 s.

`seed-point` must therefore, before creating the slot:

- measure W (two `pg_current_wal_lsn()` samples a minute apart, or the larger of that and the
  last `pg_stat_wal.wal_bytes` delta), ask the operator for an expected D, and compute the
  budget with a safety factor of 1.5;
- read `max_slot_wal_keep_size` and refuse if it is finite and below the budget, or unlimited
  with free disk below 1.5 times the budget (an unlimited slot on a full disk puts the database
  in read-only mode; the lab saw `cannot execute INSERT in a read-only transaction` when a
  volume filled, `docs/research/2026-11-09-pg15-to-17-live.md`);
- print the `supabase postgres-config update --config max_slot_wal_keep_size=<n>GB` command
  for the operator. pgmig does not write source config today and should not start silently;
  `config-sync`'s `dbPostgres` PUT is the API behind that command, so an explicit
  `--apply-source-config` flag is possible later.

During the wait, `status` reports retained bytes and `safe_wal_size`. A seed whose slot goes
`lost` cannot be repaired (the clone then has a gap nothing can fill): drop the slot and start
`seed-point` again with a newer PITR instant.

### 5.5 Clone quarantine

A clone is live and writes to itself (F1, L1). `pgmig clone-guard` runs first on the target:

- list `cron.job` and pause all of them with `cron.alter_job` (U8); record what it paused;
- list triggers whose functions call `net.http_*`, wrappers, and enabled extensions that act
  outside the database; print them; do not change them;
- check pg_net's queue and report rows (U9);
- count `cron.job_run_details` rows whose `start_time` is after the clone's creation time: the
  table arrives with months of history (L1), so only the later rows say what the clone itself
  ran, and a job that already ran there may have written rows the subscription will not
  reproduce.

The race with the first cron tick cannot be won from the target side. The source-side pause in
step 3 above closes it for S1: the clone's `cron.job` table, restored at T, already holds the
jobs inactive. Without S1, say so in the output and treat any job that ran as a reason to
reconcile the tables it writes.

Writes by cron to published tables on the clone before attach are the same alignment violation
as in 5.1 and are detected by the check in 5.6.

### 5.6 Proof of alignment

Before enabling, and again after the lag first reaches zero:

- the clone's `max(<marker>)`: `seed-point` writes one row to `pgmig.seed_marker (id, c_lsn,
  written_at)` in the quiet window. The row must exist on the clone (it was committed before T),
  and no later row may. This proves the clone is on the right side of the window;
- per published table, `n_tup_ins + n_tup_upd + n_tup_del` on the clone from
  `pg_stat_user_tables` since the clone came up must be zero before attach (a write on the clone
  of any kind is a violation). The docs say all statistics counters are reset when a server
  starts from a base backup or point-in-time recovery (P9), so the counters on a clone cover
  only what ran since it came up; also compare `pg_stat_database.stats_reset` against the clone's
  start;
- after lag reaches zero, a bounded reconcile (section 12, open question 2): the existing
  `reconcile` is one full scan per side, which at 16 TiB cannot run inside a write stop.

### 5.7 CLI and config shape

```
pgmig seed-point  [--pause-cron] [--expected-restore-minutes N] [--granularity second|minute]
pgmig clone-guard [--pause-cron] [--dry-run]
pgmig seed-attach [--dry-run]
```

Config:

```yaml
replication:
  copyData: false            # rejected unless seed is set, or --confirm-target-aligned (shipped, work-pgmig#34)
  seed:
    mode: quiet-window       # quiet-window | known-lsn
    startLsn: "0/0"          # known-lsn only, operator supplied (U4)
    stateFile: ledger/seed.json
```

`replicate` with `copyData: false` and no `seed` block fails with the section 5.1 explanation
(today: the work-pgmig#34 refusal, which a `seed` block will replace as the way past it).
`run` keeps its phases; a `seed` phase is added only after the lab (section 11) passes, because
`run` is the unattended path.

New code goes in `src/steps/seed.ts` (pure alignment, budget and SQL builders, plus the two
commands) and `src/steps/clone-guard.ts`, each with pure functions unit-tested like
`syncSlotConflict`. `replicate.ts` is 191 lines; it should gain an exported
`createSubscription(target, opts)` rather than a second copy of the statement.

### 5.8 Failure modes

| Failure | Detection | Handling |
|---|---|---|
| Slot invalidated before attach (`wal_status = lost`) | `status` and a check at `seed-attach` | drop slot, restart at `seed-point`; the budget check exists to prevent it |
| Writes resumed before T passed | source clock at "resume" vs T; marker row ordering on the clone | printing "resume" only after the source clock passes T; marker check at attach |
| Clone instant earlier than C | marker row (written after C) absent on the clone | refuse to attach; pick a later T |
| Clone instant inside a write burst (pause not honoured) | marker later than C present, or per-table writes in the quiet window found by comparing source and clone row counts of recently changed tables | refuse; S1 failed, redo |
| Platform restore refuses or drops the source slot | `seed-point` state says slot exists; check `pg_replication_slots` after the restore request (U6) | stop; the design needs a different ordering (slot created after the restore request is not an option) |
| Clone cron job wrote to a published table | `clone-guard` counters, 5.6 | reconcile those tables; if diverged, re-seed |
| `pg_replication_origin_advance` denied | error at `seed-attach` (U1) | no fallback with data copy: report, and the operator uses `copy_data = true` |
| Clone `postgres` role differs from the source role | subscription owner lacks table privileges | `doctor` already checks `pg_create_subscription`; add a table-privilege check |
| Apply conflicts after enable | `apply_error_count` rising (existing `watch` warning), the `confl_*` columns where the server has them | stop at the first one; do not skip transactions in bulk |
| Sequences on the clone behind the source | by design | `cutover` re-syncs owned sequences already |

## 6. Part B: project-to-project Storage copy

### 6.1 What the platform gives

Documented (F15 to F18, F20): an S3 endpoint on both projects, multipart with resume, ranged
reads, ListObjectsV2, a direct hostname for large objects, access keys that bypass RLS. The
`storage.objects` and `storage.buckets` tables are readable by SQL. Not documented or measured
for this use: U10 to U16. Three of them can change the shape of the tool:

- U16: keys outside the 18-key class. A real bucket with user-supplied filenames will hold
  non-ASCII names. If no route writes them to a new project, those objects cannot be copied by
  any client and need the platform. The tool must count them first and say so, not discover
  them 40 million objects into a run.
- U11: after R2NP the target already has a row for every object. Whether a PutObject keeps
  `owner_id`, `created_at` and `user_metadata` decides if a byte copy is lossless.
- U13: every Storage request reads the project database (S9). A copy at tens of thousands of
  requests per minute loads both databases.

### 6.2 Design

`pgmig storage-sync` (new command; `storage <localDir>` stays as the local-directory path).

Inventory from SQL, not from ListObjectsV2. With `SOURCE_DB_URL` already available, read
`storage.objects` with keyset pagination on `(bucket_id, name)`, 10,000 rows per page. 65
million objects is about 6,500 pages, against 65,000 list calls at 1,000 keys each, and it
returns `version`, `metadata`, `owner_id`, `user_metadata`, `is_versioned`, `archived_at` in one
pass. Reads only; the Storage docs say the schema is queryable and writes should use the API
(S9). Verify the index with `EXPLAIN` at start. The `metadata` key names (`size`, `mimetype`,
`cacheControl`, `eTag`) are recalled from the Storage server, not read in the pages above:
sample 100 rows and assert them before relying on them.

State in a local SQLite file (`bun:sqlite`, no new dependency): `objects(bucket, name, version,
size, src_etag, key_class, status, attempts, last_error, copied_at, sha256)` with status in
`pending | copying | copied | verified | failed | skipped`. Workers claim batches in a
transaction; every state change is committed before the next object. Killing the process at any
instant leaves each object `pending`, `copying` (re-queued on start) or `copied`. The copy is
idempotent: PutObject to the same key overwrites.

Copy path per object, streaming, no disk staging:

- up to 64 MiB: one GET from the source, one PutObject to the target, sha256 computed on the
  stream;
- above that: multipart with a fixed part size (64 MiB), so a resumed upload can use
  ListMultipartUploads and ListParts (F20); parts are streamed from ranged GETs;
- `Content-Type`, `Cache-Control`, `Content-Disposition`, `Content-Encoding`,
  `Content-Language` and `Expires` from `metadata`/GET response headers (F16). Custom
  `user_metadata` only if U12 is yes; otherwise counted and reported, never dropped silently.
- the direct host on both sides (F15); retry with jittered backoff on 429 and 5xx; a
  concurrency governor that halves on a run of failures and ramps back up (U13).

Buckets: created through the Storage REST API with the source's `public`, `file_size_limit`,
`allowed_mime_types` read from `storage.buckets`, before the first object. The S3
CreateBucket call cannot carry them (F16), and the current `storage` step's private default is
a documented trap. After R2NP the bucket rows exist: diff them and report drift, do not
recreate. Buckets with `versioning_status` `ENABLED` or `SUSPENDED` are refused unless
`--current-only`, because S3 has no versioning semantics here (F16, S12) and non-current
versions and delete markers are rows too. Analytics and vector buckets (`buckets_analytics`,
`buckets_vectors`, `vector_indexes` exist in the schema, L2) are out of scope: listed and
skipped.

Key-class preflight, run at `inventory`: classify each name against F17 with a pure function
(`keyClass(name)`: `ok`, `refused-400`, `refused-403`) and write counts per class and bucket.
`refused-*` objects are `skipped` with reason, listed in a CSV, and block `verify` from
reporting complete. A `--rest-fallback` mode is added only once U16 shows a route.

R2NP specifics (target rows exist, bytes do not): never use "does the target have this key"
from HEAD or List as the skip test; use a ranged GET (`Range: bytes=0-0`, 206 versus
`NoSuchKey`) or the sync's own state (U10). The first run on a clone is a full copy by
definition. Do not delete or pause the source project before verification finishes: the clone's
old files are served from the source project's bytes (F19, L1) until each one is rewritten.

Deltas and the final pass. Bulk copy takes hours to days, and Storage writes continue.
`storage-sync delta` re-reads `storage.objects` with `updated_at > watermark` (and
`created_at`), queues changed and new objects, and lists deletions as inventory differences
(report only; `--delete-extraneous` is allowed in the final pass alone). The final pass happens
inside the cutover write stop, with Storage writes stopped at the source too (an app-level
decision like the database write stop), so its length is the delta, not the dataset.

Verification, three tiers, all recorded in the state file:

1. counts and byte totals per bucket from SQL on both projects (cheap, full coverage; after
   the copy the target's `storage.objects.metadata.size` is what Storage recorded);
2. per-object size from the PutObject response or HEAD versus the inventory;
3. sampled content check: re-read N per mille of objects (default 1, plus every object above
   a size threshold) from both sides and compare sha256. ETag comparison is not used: multipart
   ETags depend on part size (F20) and the endpoint ignores `Content-MD5` and checksum headers
   (F16), so the server does not verify uploads for us.

Throughput model (derived; the mechanism is the lower of two bounds): bytes over the
client's sustained bandwidth and objects over the sustainable request rate. For the 22 TB and
65 million object case the mean object is about 340 KB. At 1 Gbit/s (125 MB/s) the bytes bound
is about 49 hours; at 10 Gbit/s about 4.9 hours. At 500 objects/s the request bound is about 36
hours; at 2,000 objects/s about 9 hours. Either could be false: U13 (per-project limits) and the
client's actual path decide. Run the copier in the same region as both projects (R2NP keeps the
region, F1); a laptop is the wrong place. Egress: at the listed $0.09 per GB uncached rate
(F22) 22 TB is about $1,980 before the plan quota if every GET bills as uncached egress; U14
says whether same-region reads do.

Credentials: S3 access keys per project (dashboard, server-side only, F15) or the session-token
form (F15); the Management API cannot create dashboard keys (U15). Environment variables
`SOURCE_S3_ACCESS_KEY_ID`, `SOURCE_S3_SECRET_ACCESS_KEY`, `TARGET_S3_*`, same loading rules as
`SecretsSchema`. Nothing goes in the state file or logs.

### 6.3 CLI and config

```
pgmig storage-sync inventory [--bucket b] [--key-class-report]
pgmig storage-sync copy      [--concurrency 32] [--bandwidth-mbit N] [--current-only]
pgmig storage-sync delta
pgmig storage-sync verify    [--sample-per-mille 1]
pgmig storage-sync status [--json]
```

```yaml
storage:
  buckets: [uploads, avatars]      # existing key
  sync:
    stateFile: ledger/storage-sync.sqlite
    sourceEndpoint: https://<src-ref>.storage.supabase.co/storage/v1/s3
    targetEndpoint: https://<dst-ref>.storage.supabase.co/storage/v1/s3
    region: ap-southeast-1
```

New code: `src/storage/` with `inventory.ts`, `state.ts`, `keys.ts` (pure), `copy.ts`,
`verify.ts`. S3 client: the AWS SDK for JavaScript v3 is what the lab used (F17), so it is the
client with a known failure table; adding it is the one new dependency, to be decided against
`Bun.S3Client` after U15/U16 probes (the Bun client's handling of the key classes is untested).

### 6.4 Failure modes

| Failure | Handling |
|---|---|
| Key class refused (F17) | counted at inventory, skipped with reason, copy not reported complete |
| `SignatureDoesNotMatch` on `//` or dot segments | same class, `refused-403` |
| Object above 500 GB or the target's file size limit | skipped with reason; the target bucket's `file_size_limit` must be at least the source's (config-sync `storage` section carries the global limit) |
| Source object deleted mid-copy (404) | mark `skipped: gone`; the delta pass reconciles |
| Target rows exist without bytes (R2NP) | expected; ranged GET decides |
| Throttling or DB load on either project | governor backs off; operator watches DB CPU; stop is safe |
| Crash or kill | resume from state; at most the in-flight objects are repeated |
| Source project deleted early | bytes lost for every clone row not yet rewritten (F19); the tool refuses `verify` success while any row is unverified, and the runbook says not to delete |
| Public bucket made private by creation default | buckets created by REST with the source's flags; `verify` re-reads `storage.buckets` on both sides |

## 7. Part C: downstream CDC consumers

### 7.1 Why a slot cannot move

A logical slot is state in one cluster: a position (`confirmed_flush_lsn`), the WAL it
requires (`restart_lsn`) and a catalog horizon (F6, P5, P7). A clone has none (F5, U5), a new
slot can only start at its creation point (F8), and the consumer's saved offset refers to the
old cluster. Debezium documents the consequence: pointing a connector at a new slot with its old
offset "can lead to silent data loss" because it resumes from the newest position (F23). The
same shape applies to any consumer that stores an LSN. There is no way to keep a consumer
running across the move without a handover.

The gap-free handover exists because the cutover already contains a moment with no writes
anywhere: after the source is write-stopped and the pgmig subscription is dropped, and before
the application repoints. A slot created on the target in that moment starts exactly where the
source's last change ended.

### 7.2 Detection

Replace the `slot_name, plugin, active` query in `checkForeignReplicationSlots` with one that
returns what a handover plan needs:

```sql
SELECT s.slot_name, s.plugin, s.database, s.active, s.active_pid,
       s.restart_lsn, s.confirmed_flush_lsn, s.wal_status, s.safe_wal_size,
       pg_wal_lsn_diff(pg_current_wal_lsn(), s.confirmed_flush_lsn) AS lag_bytes,
       r.application_name, r.client_addr, r.state, r.backend_start
FROM pg_replication_slots s
LEFT JOIN pg_stat_replication r ON r.pid = s.active_pid
WHERE s.slot_type = 'logical';
```

`inactive_since` and `invalidation_reason` are PG 17 columns (P5); gate them on
`server_version_num`, as `watch.ts` gates `pg_stat_subscription_stats`. Also read, per
consumer, the publications it uses: the slot does not name one, so list every publication on
the source with its `pg_publication_tables` (`attnames`, `rowfilter`), `pubviaroot` and the
`publish` flags, and diff against the target; a clone carries publications (catalog state), a
fresh project does not.

Classification is data, not code: `src/kb/cdc-consumers.ts`, validated at load like
`provider-hints.ts`, one entry per consumer with `match` (slot name pattern, `application_name`
pattern, plugin), `verified`, `handover` steps, `docUrl`, `lastSynced`. Initial entries:

| Entry | Match | Verified | Handover |
|---|---|---|---|
| pgmig itself | `cfg.replication.slot` | yes | ignored |
| tablesync slots | `isSyncSlot` | yes | existing refusal |
| Supabase Realtime | slot name `supabase_realtime_*` (present in `test/replicate.test.ts`, so seen in a real run); Realtime uses up to two slots (S16) | name pattern only | platform-managed; the new project makes its own; nothing to hand over |
| Debezium | operator-declared slot (property `slot.name`, always configurable) | procedure yes (F23) | F23 steps, mapped onto the cutover moment |
| Airbyte, Estuary, Fivetran, Materialize, Stitch, AWS DMS | operator-declared | names listed in Supabase's manual replication page (S15); procedures not read | "follow the vendor's move-source procedure; expect a resync unless the vendor documents slot adoption" |
| PeerDB, ClickPipes, Artie | named in `checks.ts` today | no | same generic entry, `verified: false` |
| Supabase Pipelines | not matched by name | partial | its docs: recreating the main slot rebuilds all tables (U19); plan a new pipeline on the new project |
| unknown | any other logical slot | n/a | generic entry |

Default slot names for third-party tools are deliberately not hard-coded here: they are recalled,
not read (U18). Operators declare their consumers:

```yaml
cdc:
  consumers:
    - { slot: dbz_orders, kind: debezium, publication: dbz_pub }
    - { slot: vendor_x_slot, kind: generic, note: "owned by the data team" }
  acknowledged: []          # slot names the operator has planned for; empty = cutover refuses
```

### 7.3 The cutover step

`pgmig cdc-plan` (read-only) prints, per consumer slot: its state, the consumer-specific steps,
and the SQL to create the replacement on the target. It runs from `doctor` and as a section of
the cutover banner.

In `cutover`, after step 4 (subscription dropped) and before the "repoint your app" message:

1. Gate. If any non-platform, non-pgmig logical slot exists on the source and is neither listed
   in `cdc.consumers` with a handover plan nor in `cdc.acknowledged`, refuse before the drain,
   like `confirmWritesStopped` does for the cutover phase. `--ack-cdc-consumers` acknowledges all.
2. Drain check, informational. For each consumer slot print `lag_bytes` and
   `confirmed_flush_lsn`. A slot is not provably drained by `lag_bytes = 0` for every
   tool (some confirm only at commit boundaries), so the instruction text asks the operator to
   confirm on the consumer side, as Debezium's procedure does (F23 step 6).
3. With `--create-cdc-slots`, create on the target `pg_create_logical_replication_slot(<name>,
   <plugin>)` for each declared consumer, and create any missing publication from the
   source's definition (not from the R2NP clone's inherited one without diffing it). The plugin
   must exist on the target: probe with a temporary slot at `doctor` time (U20).
4. Print the consumer steps with the new host and slot. For Debezium, F23: rename the
   connector, set `slot.name`, set `snapshot.mode = no_data`, restart after writes resume.

The ordering is the point: the slot exists before the first application write reaches the
target. Anything created after the repoint has a gap.

Rollback: if cutover aborts before the repoint, the consumers are still on the source slot (it
was never dropped; `teardown` drops only pgmig's own slot). If the repoint happened, the
consumer is on the new slot and the old slot must be dropped by the operator, because a forgotten
slot retains WAL and grows the disk (L3).

### 7.4 Failure modes

| Failure | Handling |
|---|---|
| Consumer started against the new project before its slot exists | it creates its own at the current LSN: a gap with no error (F23). The gate and the ordering above exist to prevent it |
| Consumer keeps old offsets, new slot | silent skip to the newest position; rename the connector or clear offsets per vendor |
| Plugin absent on target | caught by the `doctor` probe (U20) |
| Publication on target differs (tables, row filters, columns, `publish_via_partition_root`) | `cdc-plan` prints the diff; creating from the source definition is the default |
| `max_replication_slots` on the target too low | doctor checks target headroom (F13): one per consumer plus Realtime (up to two) plus the Pipelines main slot |
| Old slot left on the source | retains WAL; listed by `teardown --list-foreign`, dropped by hand |

## 8. Part D: config-sync replay ordering

`config-sync` runs everything in one pass. For a move through a new project the order matters
because some sections restart the database, some lock out the operator, and some depend on the
final hostname. Proposed waves, selectable with `config-sync --wave pre|live|post` (default
`all`, keeping today's behaviour for the cross-region recipe):

| Wave | When | Sections | Why here |
|---|---|---|---|
| pre | before `seed-attach` or `replicate` | `provision` (compute, disk, PITR), `dbPostgres` GUCs, `dbPooler` | restart-required GUCs (`max_connections`, `max_worker_processes`, `max_logical_replication_workers`, `max_replication_slots`, `max_wal_senders`: S5 marks them Restart: Yes) interrupt apply workers; `max_logical_replication_workers` and `max_worker_processes` are what `doctor` already asks for |
| live | while replication runs | `auth`, `realtime`, `postgrest`, `storage` config, Edge Functions then project secrets, third-party auth, then Storage buckets and objects (`storage-sync`) | none of these touch the data path; R2NP resets Auth settings, Data API exposed schemas and Realtime settings to defaults (L1), so they must be applied, and the Data API schema list is the one most often forgotten |
| post | at and after the repoint | `networkRestrictions`, `sslEnforcement`, custom domain, SSO providers | restrictions applied earlier can lock out the operator's own replication host and the CDC consumers; SAML EntityID and OAuth callbacks change with the hostname (F21) |

Specifics:

- R2NP copies compute, disk, SSL enforcement and network restrictions (S1). For a clone,
  `config-sync` should diff those and apply only differences, not blind-PUT them
  (`provision` already previews by default). SSL and network restrictions of a clone were
  not checked in the lab (L3).
- `dbPostgres` currently writes the target only. Raising the source's `max_slot_wal_keep_size`
  (section 5.4) is a source write and must be an explicit flag.
- Auth `site_url` and redirect URLs are not ref-dependent and belong in `live`. OAuth provider
  console entries are: print the target callback URL for each enabled external provider
  (`external_*_enabled` keys of `/config/auth`) so the operator adds it next to the old one
  before cutover (F21).
- Project secrets are plaintext through the API (`projectSecrets`, opt-in); keep it opt-in and
  keep the dry-run redaction.
- A failed section must not abort the wave: today's `result.err` count stays, and a wave's
  summary is written to `ledger/config-sync-<wave>.json` so a rerun skips nothing silently.

## 9. Part E: project ref and hostname change

Everything keyed on the ref changes (L1): the project URL, the direct database host
(`db.<ref>.supabase.co`), the pooler username (the `postgres.<ref>` form is recalled;
`MgmtApi.getPooler` returns the real value), API keys, the JWT signing secret, OAuth callback URLs, SAML EntityID and ACS URLs,
public Storage URLs (signed URLs are invalid), Edge Function URLs used by webhooks, CORS
allow-lists, and the DSNs held by BI tools, CDC consumers and pgbouncer-style proxies.

`pgmig repoint-plan` (read-only) produces the checklist with real values:

1. old and new URLs, DSNs, pooler users;
2. the hard-coded ref scan: query the source database for the old ref string in
   `pg_proc.prosrc`, `cron.job.command`, trigger and policy definitions, `supabase_functions`
   hook configuration and wrapper server options; each hit is a place the new project still
   points at the old one;
3. enabled OAuth providers and their new callback URLs; SAML providers with the new EntityID
   (`planSsoProviders` already reads them);
4. Edge Functions and their invoke URLs; public buckets whose public URLs change;
5. custom domain state on both projects.

Three ways to switch clients, in order of how little they depend on the platform:

| Option | Mechanism | Costs |
|---|---|---|
| A. Update client config | new URL and keys everywhere, redeploy | every client; app deploy is on the downtime path |
| B. Custom domain | CNAME to the project; documented as the way to migrate between projects (F21). Remove from the source, create and `reverify` on the target, `activate`, flip DNS | one custom domain per project; certificate issuance up to 30 minutes; whether the hostname can be attached to the target while live on the source is unverified (U17); lower the DNS TTL well before |
| C. Own edge proxy | a stable hostname in front of both projects, switched by config (the lab's edge read router pattern) | an extra hop; independent of U17 |

Sessions. The new project has a new JWT secret, so access tokens issued by the old one are
refused until refreshed. Two documented mitigations: reload auth rows inside the write stop
(`cutover --with-auth-data`, RUNBOOK section 9, with `storageKey` pinned on the client), and
register the old project's issuer as third-party auth on the new one so old tokens validate (F24;
rehearse, the first minute can return `PGRST301`). For R2NP the auth tables arrived at the
clone's instant; the cutover reload replaces them with the final state in one transaction
(`restoreAuthAtCutoverCmd`). At millions of users that dump inside the write stop is a measured
unknown: put a timing line for it in the cutover log.

## 10. End-to-end sequence for a move through a clone

```
P0  doctor, repoint-plan inventory, storage-sync inventory (key-class counts), cdc-plan
P1  source GUC change (max_slot_wal_keep_size), sized from the budget in section 5.4
P2  seed-point --pause-cron          (source; a few seconds of write pause)  -> T, C
P3  Dashboard: Restore to a New Project at T                                  (manual)
P4  clone-guard, config-sync --wave pre, seed-attach, watch
P5  config-sync --wave live; storage-sync copy (days) with delta passes; verify
P6  steady state: status/watch, cdc-plan reviewed, OAuth callbacks added, DNS TTL lowered
P7  cutover window:
      stop app writes (database and Storage); storage-sync delta (final pass);
      cutover [--with-auth-data] [--create-cdc-slots]  (drain, sequences, auth, drop sub, CDC slots)
      config-sync --wave post; repoint (A, B or C)
P8  verify (advisors), storage-sync verify, consumer-side confirmations
P9  keep the source until storage-sync verify is clean and consumers are confirmed; then
    teardown, retire
```

P1 is awkward on purpose: the source GUC change is the only source-side config write in the
whole design, and it happens before anything exists on the target.

## 11. What to test, and where

Pure unit tests in this repo (no database), in the style of `test/foreign-replication-slots.test.ts`
and `test/replicate.test.ts`:

- `retentionBudget(W, D, factor)` and the refusal rules for `max_slot_wal_keep_size`;
- `pitrTarget(sourceClock, granularity)` and the marker-ordering check;
- `keyClass(name)` over the 40 keys of F17, and over the empty key and long multibyte keys;
- the CDC classifier over a table of slot rows, including the unknown and tablesync cases;
- the config-sync wave partition (every section in exactly one wave);
- the SQL builders for `seed-attach` (origin lookup uses the exact subscription name).

Docker rig (the existing rehearsal pair, plain Postgres): a physical clone with
`pg_basebackup` plus `recovery_target_time`, S1 with a writer paused for the window, attach with
`copy_data = false` and an origin advance, then `reconcile` identical after more writes. This
tests the mechanism (F6 to F9), not the platform. A negative: the same without the pause must
fail on a duplicate key, which proves the pause is what makes it work.

supabase-lab, proposed experiment `new-project-move`, throwaway projects, one question each:

| Module | Question | Retires |
|---|---|---|
| NP01 | On a clone: `pg_replication_slots`, `pg_control_checkpoint()`, `pg_control_recovery()`, Logs Explorer lines, `pg_subscription` | U4, U5 |
| NP02 | Clone a source that holds a logical slot and a publication: slot present on the clone, source slot unchanged | U5, U6 |
| NP03 | Selector granularity and time zone; commits at known instants either side of T; is the clone a commit-time prefix | U3 |
| NP04 | `pg_replication_origin_advance`, `CREATE SUBSCRIPTION ... enabled = false`, `copy_data = false` as the managed `postgres` role, pg_subscription_rel states | U1, U2 |
| NP05 | Full S1 run at 10 GB with a write load either side of the pause; reconcile after | the whole of Part A |
| NP06 | `cron.alter_job` on a clone; pg_net queue duplicate send | U8, U9 |
| NP07 | Default `max_slot_wal_keep_size` on Pro and Team; set via CLI; slot loss under a paused consumer | U7 |
| NP08 | Storage on a clone: HEAD/GET/List of a row without bytes; PutObject onto it; row diff; `x-amz-meta-*`; REST upload of non-ASCII keys | U10, U11, U12, U16 |
| NP09 | Ramped S3 copy: request rate, DB CPU on both projects, 429 behaviour, egress meter | U13, U14, U15 |
| NP10 | Custom hostname attach on a second project while live on the first | U17 |
| NP11 | Debezium handover on a throwaway project following F23; one other tool if a trial exists | U18 (partly) |

Each module follows the lab's habit: record project, Storage and Postgres versions, n per
cell, and what was not measured.

## 12. Open questions

1. R2NP is Dashboard only (F2). Is there a supported way to request the restore with a named
   instant from a script, or does the operator step stay manual? Everything here assumes manual.
2. Verification of a 16 TiB seeded copy. `reconcile` is one scan per side and is meant to run
   in the write stop. Options: a per-table bounded reconcile (a `where` predicate on an
   immutable range or a timestamp column, with the caveat of tables without one); a two-phase
   run that compares live and drills only buckets that stay different once the lag is zero;
   or accepting count-and-sample verification at cutover. Needs a design of its own.
3. Does S1's write pause have to cover the published tables only, or every table? Auth and
   Storage metadata changes are outside the publication and handled at cutover, so published
   tables only; confirm with NP05.
4. Is a pause by an app-level write stop acceptable for the customers this targets? If not, S2
   (U4) is the only no-pause route.
5. Tables not in the publication (`auth`, `storage`, `vault`, anything excluded) are as of T on
   the clone and are replaced at cutover only for auth. Storage metadata rows added after T are
   missing from the clone's `storage.objects`; the final `storage-sync` pass creates them by
   PutObject. State this in the cutover log.
6. Sequences on the clone are as of T. `cutover` re-syncs owned sequences; sequences not owned by
   a published table's column are not found by its query and need `opts.sequences`.
7. Should `seed-point` own the cron pause, or should it only print the jobs and let the operator
   decide? A source-side cron pause skips ticks (pg_cron does not catch up after a restart or
   resize, L3), so the choice has a production cost.
8. Large `auth.*` reloads inside the write stop: size and time unknown.

Open items from this document are tracked as cards on the project board, not here.

## 13. References

Supabase docs (read 2026-12-03 from the documentation mirror; URLs as the mirror prints them):

- S1 Restore to a new project: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/platform/clone-project.mdx
- S2 Backups and PITR: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/platform/backups.mdx
- S3 Upgrading: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/platform/upgrading.mdx
- S4 Database size: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/platform/database-size.mdx
- S5 Custom Postgres config: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/database/custom-postgres-config.mdx
- S6 Compute and disk: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/platform/compute-and-disk.mdx
- S7 S3 compatibility: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/storage/s3/compatibility.mdx
- S8 S3 authentication: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/storage/s3/authentication.mdx
- S9 Storage schema: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/storage/schema/design.mdx
- S10 Copy objects: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/storage/management/copy-move-objects.mdx
- S11 File limits: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/storage/uploads/file-limits.mdx
- S12 Object versioning: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/storage/buckets/object-versioning.mdx
- S13 Custom domains: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/platform/custom-domains.mdx
- S14 Egress: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/platform/manage-your-usage/egress.mdx
- S15 Manual replication: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/database/replication/manual-replication-setup.mdx and https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/database/replication.mdx
- S16 Realtime concepts (replication slots): https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/realtime/concepts.mdx

PostgreSQL docs (PG 19 "current" tree unless a version is in the URL):

- P1 CREATE SUBSCRIPTION: https://www.postgresql.org/docs/current/sql-createsubscription.html
- P2 pg_createsubscriber: https://www.postgresql.org/docs/current/app-pgcreatesubscriber.html
- P3 Replication management functions: https://www.postgresql.org/docs/current/functions-admin.html
- P4 Streaming replication protocol (`CREATE_REPLICATION_SLOT`, `BASE_BACKUP`): https://www.postgresql.org/docs/current/protocol-replication.html
- P5 pg_replication_slots: https://www.postgresql.org/docs/current/view-pg-replication-slots.html
- P6 Replication settings: https://www.postgresql.org/docs/current/runtime-config-replication.html
- P7 Logical decoding concepts: https://www.postgresql.org/docs/current/logicaldecoding-explanation.html
- P8 Logical replication restrictions (PG 17 text): https://www.postgresql.org/docs/17/logical-replication-restrictions.html
- P9 Monitoring statistics: https://www.postgresql.org/docs/current/monitoring-stats.html
- P10 Replication progress tracking: https://www.postgresql.org/docs/current/replication-origins.html
- P11 ALTER SUBSCRIPTION: https://www.postgresql.org/docs/current/sql-altersubscription.html
- P12 Recovery target settings: https://www.postgresql.org/docs/current/runtime-config-wal.html
- P13 Control data functions: https://www.postgresql.org/docs/current/functions-info.html

Published measurements by the author (supabase-lab runs; each page lists its modules and what
was not measured):

- L1 Major-version upgrade guide, clone table and Storage section: https://erfi.dev/guides/supabase-postgres-major-upgrade-e2e/
- L2 Storage surface (delete guard, list v2, S3 key classes): https://erfi.dev/reference/supabase-storage-surface/
- L3 DR tiers (restore to a new project, slots across restores): https://erfi.dev/reference/supabase-dr-tiers/
- L4 Resilience runbook (warm standby build): https://erfi.dev/guides/supabase-resilience-runbook/
- L5 Storage large objects (multipart, ranges): https://erfi.dev/reference/supabase-storage-large-objects/

Debezium (PostgreSQL connector, section "Upgrading PostgreSQL"; the section name, not an
anchor, was verified): https://debezium.io/documentation/reference/stable/connectors/postgresql.html

In-repo: `docs/RUNBOOK.md` sections 9, 10, 12; `docs/MIGRATION-SCOPE.md`;
`docs/research/2026-11-09-pg15-to-17-live.md`.
