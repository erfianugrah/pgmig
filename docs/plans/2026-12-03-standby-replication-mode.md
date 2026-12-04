# Standby replication mode: steady-state logical replication out of a Supabase project

Status: DESIGN. Nothing in this document is implemented, except that `doctor` now reads the source's
`max_slot_wal_keep_size` and warns when the watchdog limit is at or above it, and `watch` reads the
subscription-stats column that exists on each major (work-pgmig#36, 93275d8; U9 verified on PG 15-19
containers: `sync_error_count` on 15-18, `sync_table_error_count` on 19). Written 2026-12-03 against the
pgmig tree at 73e345f. Facts carry a source tag; steps that depend on platform behaviour nobody
has measured carry a `U<n>` tag and are collected in "Unverified assumptions". The PostgreSQL
documentation mirror used is the PG 19 "current" tree; Supabase runs PG 15 and 17, so version
gates are stated where they matter.

## 1. Problem

Customers want a continuous copy of a Supabase database somewhere else: a disaster-recovery
copy in another region or provider, a read-only copy for another team, or an exit path. The
databases in question reach 16 TiB, where `pg_dump` is not an option. Supabase's own offerings
do not cover Postgres-to-Postgres: Pipelines (public alpha) targets BigQuery, ClickHouse,
DuckLake and Snowflake, read replicas live inside the project and have no documented promotion
path (G1, L3), and "manual replication" is a pointer to logical replication with a third-party
tool (G1, G2).

pgmig already speaks native logical replication and has the safety checks that matter, but its
flow ends at `cutover`. `watch` polls the initial copy and a WAL-bloat watchdog, then returns
(`src/steps/watch.ts`). This document designs a steady state: a subscription that stays up for
months, with lag and RPO reporting, a retention guard on the source's slot, schema-drift
handling, a sequence cadence, restart-safe resume, alert hooks and a promote path.

Non-goals: automating application failover (DNS, routing, keys: `docs/plans/2026-12-03-move-via-new-project.md`
section 9 covers the shape of that), physical or block-level replication, a DDL replication
engine, replacing Pipelines for warehouse destinations, and multi-master or bidirectional use.

## 2. What exists today

Read for this document: `src/steps/watch.ts`, `status.ts`, `cutover.ts`, `teardown.ts`,
`replicate.ts`, `checks.ts`, `run.ts`, `src/config.ts`, `src/engine/*` (including
`evaluateRetentionHeadroom` in `src/engine/debezium.ts`), `test/watch.test.ts`,
`test/retention-watchdog.test.ts`, `docs/RUNBOOK.md` sections 8, 9 and 12.

| Piece | Behaviour | Gap for a standby |
|---|---|---|
| `watch` | loops until every `pg_subscription_rel` row is `r`; fails on `wal_status = lost`, on retained WAL above `watchdog.maxRetainedWalMb` (default 2048), on 5 consecutive poll failures, or at `syncTimeoutMin` (default 240); warns on rising `apply_error_count` and `sync_error_count`, a missing worker, and a worker without a walsender | exits when sync finishes; has a deadline; no time-based lag; no history; no alert sink |
| `status` | one-shot snapshot: subscription enabled, table states, slot active, `walRetainedMb`, `lagBytes` clamped at 0 | no time lag, no `wal_status` or `safe_wal_size`, no thresholds, `--require-synced` is its only exit code |
| `cutover` | gate on `r`, quiesce check, drain `confirmed_flush_lsn` lag to 0, re-sync owned sequences, optional auth reload, `DISABLE`, `SET (slot_name = NONE)`, `DROP SUBSCRIPTION` | it is the promote path for a planned move; it needs the source reachable for the drain |
| `teardown` | drops subscription, terminates a lingering walsender, drops slot and publication | fine as is |
| `run` | `preflight, replicate, watch, reconcile, cutover` phases, `--json` NDJSON events | no steady-state phase |
| `evaluateRetentionHeadroom` (Debezium engine) | a pure verdict of ok, warn or abort from elapsed time against a retention window | the right shape to copy for slot headroom |
| doctor capacity checks | slot and sender headroom on the source, worker processes on the target, foreign slots | no `max_slot_wal_keep_size` read at all |

Three specific problems the standby mode inherits:

1. `watchdog.maxRetainedWalMb` defaults to 2048. Supabase documents a default
   `max_slot_wal_keep_size` of about 512 MB (G4, U1). If that holds on the source, the slot is
   invalidated at 512 MB and the watchdog never fires: it watches a number that cannot be
   reached. `doctor` should read the setting and say so (small, independent of this design).
2. `watch.ts` reads `pg_stat_subscription_stats.sync_error_count`. The PG 19 docs have
   `sync_table_error_count` and `sync_seq_error_count` and no `sync_error_count` (H7). The read
   is inside a try/catch, so on PG 19 the error-loop warning silently disappears. PG 15 to 18
   still having `sync_error_count` is recalled, not read.
3. `status` and `watch` compute retained bytes and `wal_status` separately. A standby needs the
   same numbers in a third place; extract one function first.

## 3. Verified facts

Fact IDs are `H<n>`. Source tags: `G<n>` Supabase docs, `Q<n>` PostgreSQL docs, `L<n>` the
author's published supabase-lab measurements. URLs at the end.

| # | Fact | Source |
|---|---|---|
| H1 | Supabase supports three replication methods: read replicas, Pipelines (managed CDC, public alpha, destinations BigQuery, ClickHouse, DuckLake, Snowflake) and manual replication with the user's own tool or a Postgres subscriber | G1 |
| H2 | Manual replication guidance: XL compute or larger and the IPv4 add-on recommended, direct connection only (pooler does not work), the `postgres` user below PG 17 and a `REPLICATION` role from PG 17; for PG 17 and later a subscriber can use a read replica's connection string | G2, G3 |
| H3 | "Size WAL retention for the consumer's maximum expected lag or downtime and the database's WAL generation rate ... Monitor each slot's retained WAL and `wal_status` instead of treating a configured limit as a guarantee" | G2 |
| H4 | `max_slot_wal_keep_size`: Postgres default -1 (unlimited), a finite value can invalidate a lagging slot, enforced at checkpoint time. Supabase: CLI-only, no restart, example `4GB`; "by default ... about 512 MB", stated under the Free Plan WAL heading. `checkpoint_timeout`, `wal_keep_size`, `max_wal_size`, `max_replication_slots` (restart), `max_wal_senders` (restart), `wal_sender_timeout`, `max_logical_replication_workers` (restart), `max_sync_workers_per_subscription`, `track_commit_timestamp` (restart) are CLI-configurable | Q6, G4, G5 |
| H5 | `pg_replication_slots`: `active`, `restart_lsn`, `confirmed_flush_lsn`, `wal_status` (`reserved`, `extended`, `unreserved`, `lost`), `safe_wal_size` (NULL when unlimited or lost), `inactive_since`, `invalidation_reason` (`wal_removed`, `rows_removed`, `wal_level_insufficient`, `idle_timeout`). `idle_replication_slot_timeout` invalidates a slot idle past the value, at checkpoint. Which release added `inactive_since`, `invalidation_reason` and the idle timeout is recalled (PG 17, 17, 18), not read | Q2 |
| H6 | Supabase's monitoring page reads the same fields: `active`, `wal_status`, `safe_wal_size`, retained WAL from `restart_lsn`, `pg_stat_replication`, `pg_stat_subscription` (`received_lsn`, `latest_end_lsn`, `latest_end_time`); Pipelines shows Lag, WAL retention remaining, Last check-in, Slot status, and warns that byte lag "includes unrelated database activity" | G3, G6 |
| H7 | `pg_stat_replication` has `write_lag`, `flush_lag`, `replay_lag` (documented as time from flushing WAL locally to the standby's notification, in the synchronous-commit framing) and `reply_time`; `pg_stat_subscription` has `received_lsn`, `last_msg_send_time`, `last_msg_receipt_time`, `latest_end_lsn`, `latest_end_time`; `pg_stat_subscription_stats` has `apply_error_count` and, in PG 19, `sync_table_error_count`, `sync_seq_error_count` and the `confl_*` conflict counters | Q3 |
| H8 | DDL is not replicated. A schema change on the publisher that no longer fits the subscriber's table makes replication error until the subscriber is updated; applying additive changes to the subscriber first avoids intermittent errors. Large objects are not replicated. Sequence values are not replicated (PG 17 text: "the sequence itself would still show the start value"); in the PG 19 text `ALTER SUBSCRIPTION ... REFRESH SEQUENCES` exists but requires a PG 19 publisher | Q4 |
| H9 | Measured managed-to-managed standby: lag 34 ms to 1,057 ms cross-region, about 245 to 276 ms right after a 1M-row initial sync; a DDL applied to the primary only stalled all table replication and resumed in about 6.1 s once the subscriber had it; the first insert after promotion without a sequence re-sync fails with `duplicate key value violates unique constraint "<table>_pkey"`; `auth.*` and `storage.*` stream zero changes at any tested size; `max_worker_processes` was 6 on Micro and Small | L2 |
| H10 | A logical slot's confirmed position is persisted only at checkpoint; after a crash it can return to an earlier LSN and changes are sent again. Replication origins track replay progress crash-safely so the consumer can skip repeats | Q1, Q5 |
| H11 | Three logical slots (`pgoutput` and `wal2json`) survived a resize, a read-replica create and remove, and a project restart, 3 of 3 runs, with no duplicate or gap; the streaming consumer was disconnected by each and had to reconnect or the slot sat inactive and retained WAL. An unclean stop, a PITR restore and a major upgrade were not run | L1 |
| H12 | In-place restore: subscriptions and replication slots must be dropped first and recreated after, only the Realtime slot is exempt; a standby's subscription dies with a primary restore and must be rebuilt with a re-sync. A dropped subscription can leave its slot on the publisher (after a plain drop and after `slot_name = none`) and a forgotten slot retains WAL and grows the disk | G7, L1, L2 |
| H13 | Slots and WAL senders per compute: 5 on Micro, Small, Medium, 8 Large, 24 XL, 80 from 2XL (the lab read 10 on Micro and Small, a mismatch with the docs table). Realtime uses up to two slots | G8, G9, L2 |
| H14 | A disk filled by WAL puts the database in read-only mode; the lab saw `cannot execute INSERT in a read-only transaction` when a volume filled | G10, `docs/research/2026-11-09-pg15-to-17-live.md` |
| H15 | A logical slot can be created on a hot standby if `hot_standby_feedback` is set, a physical slot between primary and standby is recommended, and slot creation can wait for activity on the primary; the slot is invalidated if required rows are removed. Failover slots (`failover` option) need `sync_replication_slots`, a physical slot and `hot_standby_feedback` on the standby | Q1 |
| H16 | Dropping a subscription whose publisher is unreachable: set `slot_name = NONE` first; if the remote instance still exists, drop the slot and any tablesync slots by hand or they keep reserving WAL | Q10 |
| H17 | The PG docs recommend disabling a subscription before promoting a standby it follows and re-enabling it after `ALTER SUBSCRIPTION ... CONNECTION`; a subscriber left enabled can keep receiving from the old primary | Q1 |
| H18 | `pg_sequences.last_value` is the last value written to disk, can be greater than the last value handed out when caching is used, and reads NULL without `USAGE` or `SELECT` on the sequence | Q7 |
| H19 | AWS DMS, a tool Supabase's manual replication page lists, "is able to replicate schema changes" | G2 |

## 4. Unverified assumptions

| # | Assumption | What would settle it |
|---|---|---|
| U1 | Default `max_slot_wal_keep_size` on paid plans (H4 states 512 MB under the Free Plan heading) and any platform-side limit above it | `show max_slot_wal_keep_size` on Pro and Team throwaway projects |
| U2 | What the platform does when a slot retains WAL to the disk limit or goes `lost`: disk autoscale interplay (whether and when a volume expands for retained WAL was not read for this document), read-only transitions, any automatic slot drop | pause a consumer on a small project and watch |
| U3 | `pg_stat_replication.write_lag`, `flush_lag` and `replay_lag` are populated for a logical walsender on a managed project (the docs describe them for standbys and synchronous commit) | read them during a subscription |
| U4 | A PG 17 read replica works as the publisher for a long-lived subscription on a managed project: slot creation, `hot_standby_feedback` (CLI-only), behaviour over replica restart and resize, invalidation by recovery conflict | lab module with a replica |
| U5 | Slot survival over a PITR restore, an in-place restore and an unclean stop of the source. H12 says drop first; the lab did not run them | lab module on throwaway projects |
| U6 | A role pgmig uses can create a heartbeat table and publish it, and write to it every few seconds, on the source; sub-minute `pg_cron` as an alternative writer | try both |
| U7 | The apply throughput ceiling of one subscription against a high-write 16 TiB source, and whether parallel apply is available on the chosen subscriber version | scale harness (`test/scale.harness.ts`) with a write load |
| U8 | `ALTER SUBSCRIPTION ... SKIP`, `disable_on_error` and `CONNECTION` are available to the subscriber role on a Supabase-hosted target (the target may be any Postgres) | try on a Supabase target |
| U9 | `sync_error_count` exists on PG 15 to 18 and was renamed in PG 19 (H7 reads the PG 19 text) | read the PG 17 and 18 views |
| U10 | The platform's response when `max_replication_slots` is exhausted by the standby plus Realtime plus consumers | fill the slots on a throwaway project |
| U11 | Whether a self-managed target behind NAT can reach the source's direct host at all without the IPv4 add-on (H2 says the add-on is recommended, not why) | trial from an IPv6-less host |

## 5. Design

### 5.1 Modes and topology

`replication.mode: migrate` (default, today's behaviour) or `standby`. A standby is one
publication, one slot, one subscription, a set of monitors, and a state file. Four targets:

| Target | Subscriber | pgmig does |
|---|---|---|
| T1 | Postgres that pgmig can connect to (self-managed, another cloud, another Supabase project) | creates the subscription, monitors both ends, runs sequence sync and drift checks, promotes |
| T2 | the same, but a read replica of a PG 17+ Supabase project is the publisher (H2, U4) | as T1; adds replica-specific checks (`hot_standby_feedback`, recovery-conflict invalidation) |
| T3 | an external consumer (a CDC tool, Pipelines) | source side only: slot retention, lag from `confirmed_flush_lsn`, schema drift against a declared target is not possible |
| T4 | Supabase Pipelines | not managed by pgmig; the retention guard still applies to its slot |

T1 is the design target; T2 follows from it; T3 and T4 reuse the source-side half.

Setup (`pgmig standby init`) reuses `replicate()`: explicit table list (the `FOR ALL TABLES`
publication needs superuser, `replicate.ts`), `SERVICE_OWNED_SCHEMAS` refusal (H9: the managed
schemas stream nothing), the direct-host assertion, `withNoStatementTimeout` and the quiet DDL
around `CREATE SUBSCRIPTION`. Initial data comes from either the logical copy or the seeded
attach in `docs/plans/2026-12-03-move-via-new-project.md` section 5; at 16 TiB use the seeded
attach, because the slot retains WAL for the whole of an initial copy.

Subscription options to set deliberately, all in the `CREATE SUBSCRIPTION` reference (Q8):
`disable_on_error` off by default for a standby so a transient error retries (the error counters
alert instead), `streaming` set explicitly (the catalog column has `f`, `t`, `p`; the default
differs by release and was not checked), `synchronous_commit` left at its subscription default
(the docs call `off` safe for logical replication), and `origin = any` unless a topology says
otherwise. A dedicated role with the `REPLICATION` attribute from PG 17 (H2) instead of
`postgres`.

Jobs on the standby: a standby that carries `pg_cron` jobs copied with the data must not run them
while it follows the source, or it writes rows the subscription then conflicts with. `init`
records every active job id in `state.json` and pauses it with `cron.alter_job` (whether the
role may call it is the other plan's U8); `promote` re-enables exactly those. `pg_net`
webhook triggers do not fire under apply, because the apply worker runs with
`session_replication_role = replica` (recalled from the Postgres source, not read in the pages
above); a standby that is itself a Supabase project still needs its cron paused.

Slot count: one for the standby plus one per tablesync worker during any later
`REFRESH PUBLICATION` copy, plus Realtime (up to two) and any consumers (H13). `doctor` already
checks headroom; extend it to count the standby's own future needs.

### 5.2 Lag and RPO

Four numbers, each with the failure it hides:

| Metric | Query | Hides |
|---|---|---|
| `slot_lag_bytes` | source: `pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)` | counts WAL the slot will never send (autovacuum, other databases, `cron.job_run_details`): grows on an idle but busy-looking cluster (H6) |
| `apply_lag_bytes` | source LSN minus target `pg_stat_subscription.latest_end_lsn` (leader worker row, `relid IS NULL`) | one poll's skew; the two reads are not simultaneous |
| `feedback_age_s` | target: `now() - latest_end_time`; source: `now() - reply_time` of the slot's walsender row | a subscriber alive but stuck; a worker with a pid and no progress (the case `watch` already warns about) |
| `rpo_s` | heartbeat, below | needs a writer on the source |

RPO means how much data would be lost if the source vanished now: the age of the newest change
the standby holds. Bytes cannot say that, so measure it end to end with a heartbeat. A table
`pgmig.heartbeat (id int primary key, src_ts timestamptz, n bigint)` is in the publication.
pgmig updates the single row every `heartbeat.intervalSec` (default 10) with the source's
`clock_timestamp()`. Each poll reads, in the same cycle, the source's current
`clock_timestamp()` and the target's copy of the row:

```
rpo_s = source_clock_now_at_poll - heartbeat.src_ts_seen_on_target
```

Both values are on the source's clock, so host clock skew between the two databases drops out;
the error is bounded by the heartbeat interval plus the poll interval. Report the current value,
and p50, p95 and max over a rolling hour and day, written to the sample log (5.7). The heartbeat
costs one tiny WAL record per interval. It requires a write to the source and one DDL (U6);
without it `rpo_s` is reported as `unknown` and `slot_lag_bytes` is the only measure, with the
caveat printed. Time-lag columns in `pg_stat_replication` (H7) are added when U3 passes, as a
cross-check, not as the primary number.

Reporting: `standby status` prints the table and exits 0, 1 or 2 (ok, warn, critical, Nagios
style); `--json` emits one object. Targets (`rpoWarnSec`, `rpoCritSec`) are config.

### 5.3 Slot-retention guard

State per poll, from the source: `wal_status`, `safe_wal_size`, retained bytes from
`restart_lsn`, `active`, `inactive_since` and `invalidation_reason` when the server has them
(H5; gate on `server_version_num`), `pg_ls_waldir()` total, and the WAL generation rate (EWMA of
`pg_current_wal_lsn()` deltas, never from a single pair of samples).

Derived, shown in every report: `time_to_loss_s = safe_wal_size / wal_rate` when
`safe_wal_size` is not NULL. NULL means either unlimited retention (then the disk is the limit:
`time_to_disk_full_s` from free disk, if it can be read) or a lost slot; the two cases are told
apart by `wal_status`.

Verdicts, a pure function in the style of `evaluateRetentionHeadroom` (ok, warn, critical,
lost):

| Condition | Verdict |
|---|---|
| `wal_status = lost` or `invalidation_reason` set | lost: re-seed required |
| `wal_status = unreserved`, or `time_to_loss_s` below `critTimeToLossSec` (default 1800) | critical |
| `safe_wal_size` below `warnSafeWalPct` of the configured limit (default 50), or `inactive_since` older than `warnInactiveSec` | warn |
| otherwise | ok |

The mechanism behind the numbers: a finite `max_slot_wal_keep_size` is enforced at checkpoint
(H4), so a slot can be one checkpoint from loss while the last poll said `reserved`. The guard
therefore leaves a margin and reads `checkpoint_timeout`.

On breach pgmig alerts and does not act, by default. `retention.onBreach: alert | drop-slot`.
`drop-slot` exists because the trade is real: an unlimited slot on a full disk makes the source
read-only (H14), and losing the standby costs a re-seed while losing the source's writes costs
an outage. It is an explicit opt-in per standby, taken only when the verdict is critical and
`time_to_disk_full_s` is under a floor, and it records what it did. The default is not
`drop-slot` because the person who owns the DR copy and the person who owns the source's
availability are often not the same.

What to set on the source, which pgmig only recommends (it does not write source config): a
finite `max_slot_wal_keep_size` sized as `wal_rate x max_tolerated_outage x 1.5` and no larger
than the disk headroom, via `supabase postgres-config update` (H4). Example arithmetic, not a
measurement: 5 MB/s and a 4 h tolerated outage is about 72 GB x 1.5 = 108 GB. At the documented
512 MB default the same slot lasts about 100 s (U1). `doctor` gains a check that reads
`max_slot_wal_keep_size`, the observed WAL rate, and `watchdog.maxRetainedWalMb`, and prints
the time-to-loss it implies.

What the managed platform does on a `lost` slot or a full disk is not documented in the pages
read (U2). Treat it as: the standby is gone, the source may be read-only, and the first signal is
yours.

Recovery from `lost`: drop the subscription and slot (H16), re-seed (the seeded attach, or
`copy_data = true` for tables small enough). Per-table resync, for one table that fell out
of step: remove the table from the publication, truncate it on the standby, add it back, and
`REFRESH PUBLICATION`, which copies it again (`replicate()` already does the refresh);
documented as `standby resync <table>`.

### 5.4 Schema changes

Logical replication replicates rows only (H8). The standby needs the schema first and every
later change in a safe order. Rules, from the Postgres text and the lab (H8, H9):

| Change on the source | Order | Why |
|---|---|---|
| add a nullable column or one with a default | standby first | the apply worker errors if a published column is missing on the subscriber |
| add a NOT NULL column without default | not safe either way; use expand/contract | rows already streaming have no value |
| add a table | create it on the standby, `ALTER PUBLICATION ... ADD TABLE`, then `ALTER SUBSCRIPTION ... REFRESH PUBLICATION` | the refresh copies it (a copy on a big table loads the source) |
| drop a column | source first, then standby | dropping on the standby first breaks apply for in-flight rows |
| rename | treat as add then drop; coordinate both sides | otherwise apply stalls with a missing column (H9: all tables wait, about 6.1 s once fixed) |
| change a type | expand/contract | a type that does not match errors on the first row, and no order of a single statement avoids a window |
| change replica identity or primary key | both sides before data flows | UPDATE and DELETE need an identity |
| index, constraint, trigger, policy, function, view | standby independently; no replication effect, but uniqueness stricter on the standby causes conflicts | |

Tooling, `pgmig standby drift` (read-only, runs inside `standby run` every
`drift.intervalSec`, default 60): fingerprint each published table on both sides (column
name, `format_type`, not-null, generated, default presence, primary key and unique constraint
columns, replica identity) from `pg_attribute`, `pg_constraint` and `pg_class`; classify:

| Class | Severity |
|---|---|
| column missing on the standby | critical, blocking (apply will error) |
| type mismatch, NOT NULL stricter on the standby than the source | critical |
| standby has an extra column | ok if nullable or defaulted, warn otherwise |
| table missing on the standby | critical if in the publication, info if not |
| table on the source not in the publication | info |
| publication membership differs from config | warn |
| standby unique constraint the source lacks | warn (conflict risk) |

`pgmig standby ddl <file.sql> --order auto|standby-first|source-first` applies a reviewed DDL file
to the standby (in a transaction with a `lock_timeout`), prints the source statement to run,
then waits for `drift` to go clean and for `apply_error_count` to stop rising. It does not run
DDL on the source. It exists so the order is mechanical.

Rejected: capturing DDL with an event trigger on the source and replaying it. It writes to the
source, needs privileges a managed `postgres` role may not have (not checked), and replays
statements that differ across versions. If automatic DDL replication is required, the tool is
AWS DMS (H19), which is outside pgmig; say so in the docs.

### 5.5 Sequences

Sequence values do not replicate up to PG 18 (H8). A promoted standby with stale sequences
collides on its first insert (H9). `cutover` fixes this once, inside the write stop. A standby
has a second need: if the source is lost (5.8, disaster mode) there is no write stop and no
final value to read.

`sequences.syncIntervalSec` (default 300): read `last_value` and `is_called` for every
sequence owned by a published table (the query in `cutover.ts`), in one batch through
`pg_sequences` where the role can read them (H18: NULL without privilege, and it reflects
the value written to disk, which with caching can be ahead of the last value handed out, so it
errs on the safe side), and apply to the standby with `setval(seq, max(current, source + margin))`.
Never lower a sequence. The margin covers what the source hands out between the last sync and
the loss: `margin = ceil(observed_increment_rate x (syncIntervalSec x 2))` per sequence, with a
floor; gaps in a sequence are harmless, collisions are not. At a planned promote the source is
stopped, the margin is zero and the value is exact (the existing `cutover` step).

Sequences not owned by a published column are not found by that query; `cutover` already takes
`opts.sequences` for them. Add `sequences.extra` to config. On PG 19 with a PG 19 publisher,
`REFRESH SEQUENCES` replaces this (H8); the code path is gated on the publisher version and
Supabase does not offer PG 19 in the docs read.

### 5.6 Restart-safe resume

Two separate things must survive a restart.

The data path is server-side and already safe. The subscription, its slot and the origin
progress live in the two databases. If the subscriber restarts, the apply worker restarts and
resumes from its origin position. If the source restarts, the slot persists (H11) and the
walsender reconnects; a slot position can move back after a crash and the origin makes the
subscriber skip the repeats (H10). If the pgmig process dies, nothing in the data path
notices. pgmig must never be required to be running for replication to continue.

The control path (samples, alert state, drift fingerprints, the sequence watermark, heartbeat
counter) is pgmig's. It keeps it in `ledger/standby/`:

- `state.json`, written by write-then-rename: config hash, slot and subscription names, last
  alert level and time per rule, last sequence sync, last drift fingerprint;
- `samples.ndjson`, append-only, one line per poll (the format the planned downtime history
  already uses, `docs/plans/2026-08-04-cutover-downtime-and-region-change.md`), rotated by day.

`standby run` handles SIGTERM by finishing the current poll and exiting 0, exits non-zero on a
condition it cannot continue from (config mismatch with the live subscription, source
unreachable for `maxBlindSec`), and is meant to run under a supervisor. It does not
daemonize. On start it compares `state.json` with the live objects: a missing slot, a missing
subscription or a subscription pointing at a different publication is `topology_unwound`
(H12: an in-place restore of the source does this) and is reported with the recovery
steps, not repaired. A gap in `samples.ndjson` longer than twice the interval is reported as a
monitoring gap, so a long pgmig outage is visible after the fact.

One-shot use for cron or a scheduler: `standby status --json` with the exit codes in 5.2. It
reads `state.json` for alert dedupe but writes nothing.

### 5.7 Alerting hooks

Output is data first. `standby run --json` writes NDJSON events to stdout, as `run --json` does
(human logs to stderr). Events: `sample`, `alert` (rule, level, value, threshold, first-seen),
`recovered`, `topology_unwound`, `monitor_gap`.

Sinks, all optional, none vendor-specific:

- `--hook <cmd>`: run per `alert` and `recovered` with the event JSON on stdin and the rule
  and level in environment variables; a non-zero exit is logged and does not stop the monitor;
- `--webhook <url>`: POST the event JSON; retries with backoff; a header token from the
  environment, never the config file;
- `--prom-file <path>`: write Prometheus text-format gauges atomically on every poll for the
  node-exporter textfile collector (`pgmig_standby_rpo_seconds`, `..._slot_lag_bytes`,
  `..._time_to_loss_seconds`, `..._drift_blocking`, `..._wal_status` as a labelled series);
  Supabase's metrics endpoint is the source-side alternative for slot metrics (G3, H6), and
  pgmig must not require it.

Rules and defaults, each with a cooldown and a recovery event:

| Rule | Warn | Critical |
|---|---|---|
| `rpo` | above `rpoWarnSec` (30) | above `rpoCritSec` (300) |
| `slot_status` | `unreserved` | `lost` or `invalidation_reason` set |
| `slot_headroom` | safe WAL under 50% | `time_to_loss_s` under 1800 |
| `slot_inactive` | inactive for 5 min | inactive for 30 min |
| `worker_missing` | no apply worker pid for 2 polls | for 10 polls |
| `apply_errors` | counter rising | rising for 5 polls |
| `drift` | warn-class drift | blocking drift |
| `sequences` | last sync older than 3 intervals | older than 10 |
| `heartbeat` | stale beyond 3 intervals | beyond 10 |
| `monitor_gap` | polls missed | `maxBlindSec` exceeded |
| `slots_free` | under 2 free | 0 |
| `source_wal_dir` | `pg_ls_waldir` above a configured size | above a higher one |

Alert text names the next action in plain words (which command, which doc section), as
`watch` does today.

### 5.8 Promote and cutover

Planned promote reuses `cutover()` and keeps its safety properties (initial-sync gate, quiesce
check, drain, owned-sequence re-sync, `DISABLE`, `slot_name = NONE`, `DROP`). `standby promote`
adds, around it:

1. refuse unless `--confirm-writes-stopped` (the same convention as `run --through cutover`);
2. stop the monitor's heartbeat writer;
3. run a final `drift` and `sequences` pass, then `cutover` (lag must reach 0 on the source's
   slot);
4. the parts the data path does not carry: auth rows (`--with-auth-data`, RUNBOOK section 9)
   and Storage objects (`storage-sync delta` in the other plan), then re-enable the cron jobs
   the standby setup paused, and run the standby's first-write checks (sequences exact, a
   write and read of a canary row);
5. print the repoint checklist (the other plan's section 9) and the fail-back option: reverse
   replication with `copyData: false` and `--confirm-target-aligned` (RUNBOOK section 12, the
   flag from work-pgmig#34), valid only while the old source has taken no writes since the drain.

Disaster promote, `standby promote --source-lost`, when the source cannot be reached:

- skip the drain and the quiesce check (they need the source);
- `DISABLE`, `SET (slot_name = NONE)`, `DROP` work without the source (H16, and
  `cutover.ts` step 4 already does exactly this sequence);
- report the data-loss estimate: the target's origin position
  (`pg_replication_origin_status.remote_lsn`, `pg_stat_subscription.latest_end_lsn`) and the last
  sampled `rpo_s` and `slot_lag_bytes` from `samples.ndjson`. These are estimates: the true tail
  is unknowable without the source;
- sequences: apply the last synced value plus margin (5.5), never an unmargined stale value; if
  `sequences.lastSync` is older than `3 x syncIntervalSec`, require `--accept-stale-sequences`;
- print that any slot on the old source must be dropped if it comes back (H16), and that the old
  source must not be allowed to take writes (split-brain).

What a promote cannot do: reconcile 16 TiB (see section 8) or carry anything outside the
publication.

### 5.9 CLI and config shape

```
pgmig standby init    [--seeded]
pgmig standby status  [--json]
pgmig standby run     [--interval 15] [--hook CMD] [--webhook URL] [--prom-file F] [--json]
pgmig standby drift
pgmig standby ddl <file.sql> [--order auto|standby-first|source-first]
pgmig standby resync <schema.table>
pgmig standby promote [--source-lost] [--with-auth-data] --confirm-writes-stopped
```

```yaml
replication:
  mode: standby
standby:
  heartbeat:  { enabled: true, intervalSec: 10, table: pgmig.heartbeat }
  targets:    { rpoWarnSec: 30, rpoCritSec: 300 }
  retention:  { warnSafeWalPct: 50, critTimeToLossSec: 1800, warnInactiveSec: 300, onBreach: alert }
  sequences:  { syncIntervalSec: 300, extra: [] }
  drift:      { intervalSec: 60 }
  alerts:     { cooldownSec: 900 }
  maxBlindSec: 600
```

Placement. `src/steps/status.ts` and `watch.ts` get their slot arithmetic from one new module
`src/steps/health.ts` (`collectSlotHealth`, plus the pure `evaluateSlotHeadroom` and
`retainedMb`), changed first and covered by the existing tests. The standby code goes in
`src/standby/`: `health.ts` (poll orchestration), `rpo.ts`, `retention.ts` (pure verdicts),
`drift.ts` (fingerprint and classify, pure core), `sequences.ts`, `alerts.ts` (rules, dedupe,
sinks), `state.ts`, `run.ts`, `promote.ts`. `watch.ts` stays as it is, apart from the
`sync_error_count` compatibility fix. `config.ts` gains the `standby` block with zod
defaults; no `.default([])` over a shape mismatch, per the repo's rule.

## 6. Scale: what changes at 16 TiB

- Initial load: a logical COPY at the repo's rehearsal rates is days to weeks and holds WAL the
  whole time (`docs/plans/2026-12-03-move-via-new-project.md` section 1). Use the seeded attach.
- Apply throughput: one subscription has one leader apply worker. If the source writes faster
  than the worker applies, lag grows without bound, whatever the retention setting; the
  mechanism is single-threaded apply per subscription, and a condition that would make it
  false is parallel streaming of large in-progress transactions (the subscription's `streaming`
  option, value `parallel`, Q8), which helps large transactions and keeps commit order, not
  many small ones. The remedy for many small writes is several subscriptions over disjoint
  table groups, each with its own slot and publication, at the price of consistency across
  groups (U7). Design the config to allow a list of publications from the start
  (`standby.groups`), even if the first version supports one.
- Reconcile: the existing `reconcile` is one full scan per side (`src/steps/reconcile.ts`). It
  cannot be a promote gate at this size. Verification options are listed as an open question in
  the other plan; the standby needs the same answer.
- Source load: the walsender decodes every change; a read replica as publisher (H2, U4) moves
  that off the primary, at the price of the replica's own constraints (H15).
- Slot count and WAL senders grow with groups (H13); XL is the first size with 24.

## 7. Failure modes

| Failure | Detection | Handling |
|---|---|---|
| Consumer slower than the source writes | `slot_lag_bytes` and `rpo_s` rising together, `time_to_loss_s` falling | alert; split groups or raise apply capacity; never raise retention without checking disk |
| Slot lost | `wal_status`, `invalidation_reason` | alert; re-seed; no automatic repair |
| Source disk fills from retained WAL | `source_wal_dir`, `time_to_disk_full_s` | alert; `onBreach: drop-slot` if opted in |
| Subscriber down | `worker_missing`, `feedback_age_s` on the source walsender | alert; slot retains WAL meanwhile, the guard applies |
| Source restart, resize | consumer disconnect then reconnect (H11) | none needed; alert only if inactive past the threshold |
| Source restored in place | `topology_unwound` at the next poll (H12) | report; re-seed |
| Network partition between source and subscriber | source slot inactive, target worker erroring | same as subscriber down |
| Schema drift | `drift` rule | blocking: apply stalls until the subscriber matches; fix per 5.4 |
| Apply conflict (duplicate key, missing row) | `apply_error_count` rising, `confl_*` where present | stop and investigate; skipping a transaction (`SKIP`, owner only in the PG 19 text, Q9) loses it |
| Heartbeat writer stops | `heartbeat` rule | alert; `rpo_s` becomes `unknown`, not 0 |
| pgmig process dies | `monitor_gap` on restart; external supervisor | replication continues; samples have a hole |
| `sync_error_count` missing (PG 19) | try/catch in `watch.ts` swallows it today | read `sync_table_error_count` when present |
| Slots exhausted | `slots_free` | alert before a new tablesync worker needs one |
| Promote with stale sequences | `sequences` rule, `--accept-stale-sequences` | margin and refusal in 5.8 |
| Split-brain after a disaster promote | operator error | the promote output says it; the old source must be fenced |

## 8. Open questions

1. What verifies a 16 TiB standby, in the cutover write stop or continuously? A per-table
   bounded reconcile (immutable key range or timestamp), a sampled compare, and a count-only
   check are the candidates. Shared with the other plan.
2. Is a heartbeat acceptable on a source whose owner treats it as read-only? Without it RPO is
   reported as bytes with a warning. A read-only RPO estimate is possible from
   `pg_last_committed_xact()` if `track_commit_timestamp` is on (CLI-configurable with restart,
   H4), at the price of a restart.
3. Should `standby` own the per-group subscriptions from the first version (6)? The config
   shape allows it; the first implementation could refuse more than one.
4. Supabase Pipelines and read replicas may add promotion paths. Revisit this design when the
   docs describe either.
5. `idle_replication_slot_timeout` (PG 18, H5) could invalidate an inactive standby slot on a
   source that sets it. Does the platform set it (U1)?
6. Failover slots (H15) would let a standby follow a source's own physical standby. The managed
   platform controls those GUCs; whether any of it is reachable is not known.

Open items from this document are tracked as cards on the project board, not here.

## 9. What to test, and where

Unit tests (no database), in the style of `test/retention-watchdog.test.ts` and
`test/foreign-replication-slots.test.ts`:

- `evaluateSlotHeadroom` over a table: unlimited retention, finite with room, `unreserved`,
  `lost`, `inactive_since` aging, NULL `safe_wal_size`;
- `timeToLoss` and the WAL-rate EWMA (including a counter that goes backwards after a
  restart);
- the RPO calculation with the target's heartbeat older and newer than the poll, and `unknown`;
- the drift classifier over fingerprint pairs for every class in 5.4;
- the sequence sync decision: never lowers, margin applied, stale-sync refusal in disaster mode;
- alert dedupe, cooldown and recovery; the state-file write-then-rename and a torn file;
- the `watch` compatibility fix: both column names, neither present.

Docker rig (plain Postgres pair): a standby run with a write load; pause the subscriber and
watch retained bytes and `wal_status` move with a small `max_slot_wal_keep_size`; kill and
restart the pgmig process and the subscriber and compare `samples.ndjson`; DDL drift cases;
sequence margin then a promote with the source killed (`--source-lost`).

supabase-lab, proposed experiment `standby-replication`, throwaway projects:

| Module | Question | Retires |
|---|---|---|
| SB01 | Heartbeat RPO over 24 h under a synthetic write load, against `confirmed_flush_lsn` lag and `pg_stat_replication` time lag | U3, U6 |
| SB02 | Default `max_slot_wal_keep_size` on Pro and Team; a paused consumer: retained WAL, `safe_wal_size`, `wal_status` transitions, `lost`; disk behaviour and read-only transition | U1, U2 |
| SB03 | Slot and subscription over a source resize, restart, in-place restore, PITR restore and unclean stop | U5 (extends H11) |
| SB04 | The drift classes: which stall apply, which do not, and recovery time | confirms 5.4 |
| SB05 | Sequence margin: kill the source, promote, insert at the observed rate | confirms 5.5 |
| SB06 | pgmig killed and restarted mid-run; network partition; subscriber restart | confirms 5.6 |
| SB07 | A PG 17 read replica as publisher: slot creation, restart, resize, recovery-conflict invalidation | U4 |
| SB08 | Apply ceiling: single subscription against rising write rates, parallel streaming on and off | U7 |
| SB09 | Slots exhaustion with Realtime and a consumer | U10 |
| SB10 | Subscriber-side `SKIP`, `disable_on_error`, `CONNECTION` as a Supabase-hosted target role | U8 |
| SB11 | `sync_error_count` on PG 17 and 18 | U9 |

Each module records project, Postgres and Storage versions, n per cell, and what was not
measured.

## 10. References

Supabase docs (read 2026-12-03 through the documentation mirror; URLs as the mirror prints them):

- G1 Database replication: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/database/replication.mdx
- G2 Manual replication setup: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/database/replication/manual-replication-setup.mdx and FAQ https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/database/replication/manual-replication-faq.mdx
- G3 Manual replication monitoring: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/database/replication/manual-replication-monitoring.mdx and replicate to an external Postgres https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/database/postgres/setup-replication-external.mdx
- G4 Database size (WAL on the Free Plan): https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/platform/database-size.mdx
- G5 Custom Postgres config: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/database/custom-postgres-config.mdx
- G6 Pipelines monitoring: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/database/replication/pipelines-monitoring.mdx
- G7 Backups and PITR: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/platform/backups.mdx
- G8 Compute and disk: https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/platform/compute-and-disk.mdx
- G9 Realtime concepts (replication slots): https://github.com/supabase/supabase/blob/HEAD/apps/docs/content/guides/realtime/concepts.mdx
- G10 Database size, read-only mode: same page as G4

PostgreSQL docs (PG 19 "current" tree unless a version is in the URL):

- Q1 Logical decoding concepts: https://www.postgresql.org/docs/current/logicaldecoding-explanation.html
- Q2 pg_replication_slots and replication settings: https://www.postgresql.org/docs/current/view-pg-replication-slots.html
- Q3 Monitoring statistics: https://www.postgresql.org/docs/current/monitoring-stats.html
- Q4 Logical replication restrictions (PG 17 text): https://www.postgresql.org/docs/17/logical-replication-restrictions.html
- Q5 Replication progress tracking: https://www.postgresql.org/docs/current/replication-origins.html
- Q6 Replication settings: https://www.postgresql.org/docs/current/runtime-config-replication.html
- Q7 pg_sequences: https://www.postgresql.org/docs/current/view-pg-sequences.html
- Q8 CREATE SUBSCRIPTION: https://www.postgresql.org/docs/current/sql-createsubscription.html
- Q9 ALTER SUBSCRIPTION: https://www.postgresql.org/docs/current/sql-altersubscription.html
- Q10 Logical replication subscription, slot management (PG 17): https://www.postgresql.org/docs/17/logical-replication-subscription.html

Published measurements by the author (supabase-lab):

- L1 DR tiers: https://erfi.dev/reference/supabase-dr-tiers/
- L2 Resilience runbook, warm standby build: https://erfi.dev/guides/supabase-resilience-runbook/
- L3 Read replicas: https://erfi.dev/reference/supabase-read-replicas/

In-repo: `docs/RUNBOOK.md` sections 8, 9, 12; `docs/plans/2026-12-03-move-via-new-project.md`;
`docs/plans/2026-08-04-cutover-downtime-and-region-change.md`;
`docs/research/2026-11-09-pg15-to-17-live.md`.
