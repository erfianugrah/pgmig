# Support-sweep checks (2026-12-03)

Source: an internal sweep of support and incident records (evidence kept
outside this repo). Cards: work-pgmig#29-#33.

## Rules for every lane

- New checks live in their own module and register with one line where the
  existing checks are listed; tests next to the existing ones in `test/`.
- Each check is read-only SQL, run on throwaway Postgres containers before it
  ships. Doctor checks warn with the figure; they refuse only where the
  existing doctor already refuses for the same class.
- Public mirror: no customer, ticket, incident or internal URL anywhere.
- Gates: `bun run typecheck && bun test && bun run lint`.

## Lanes

| Lane | Card | Scope |
|---|---|---|
| M1 | #29 | upgrade doctor: record datcollate/datctype/datlocprovider and collation versions with a REINDEX plan for text indexes (pg_upgrade --link keeps them); `max_locks_per_transaction` headroom vs object count; xid/mxid freeze debt with the figure; hot-standby parameters when replicas exist |
| M2 | #29 | upgrade doctor: `pg_proc.probin` version-pinned libraries vs `shared_preload_libraries`; extension-type operators used unqualified in triggers/defaults/index expressions (pg_restore runs with an empty search_path); generated columns whose expression is not immutable; PGroonga on a 17 target; unlogged tables with persistent sequences (pg_depend join with classid and refclassid both pg_class) |
| M3 | #30 | upgrade verify: bt_index_check heapallindexed (opt-in verify_heapam), owned sequences >= column max, invalid indexes, collation mismatch, class-XX lines in the server log since the upgrade |
| M4 | #31 | logical path doctor/bootstrap: target lock-table capacity vs the source object count (schema load is one transaction); source vs target locale, provider, collation version; architecture difference warning |
| M5 | #32, #33 | design docs: moving or upgrading via a new project (seeded replicate from a clone, project-to-project Storage copy, CDC consumer handoff, ref change); long-lived standby/exit replication mode with lag/RPO reporting |
