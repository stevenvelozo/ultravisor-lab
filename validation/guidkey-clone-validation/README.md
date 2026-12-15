# guidkey-clone-validation

End-to-end validation of **`PassthroughClone` with a key-hash GUID**: `OperationConfiguration.GUIDKey` in
`retold-data-mapper`. It clones Oracle tables that have no identity column and no GUID, only a natural (often
composite) key, into a Postgres lake.

The option replaces a `GUIDTemplate` with a stable digest of the record's key columns:

```json
{ "GUIDKey": { "Columns": [ "ISBN", "LOCATION", "EDITION" ], "Prefix": "BK_" } }
```

The digest follows rule `sha256-rtrim-v1`:

1. Each key value is trimmed of trailing blanks.
2. Each value is escaped: `%` → `%25`, then `|` → `%7C`.
3. The values are joined with `|`.
4. The GUID is the `Prefix` plus the first 32 hex characters of the SHA-256 of that string.

Re-running a clone therefore upserts every row onto itself instead of inserting it again.

The rule lives in one place (`DataMapper-KeyHashGUID.js`), and the unit tests pin it with digests computed outside
node. What those tests can't show is everything between Oracle and the hash:

- what text a `CHAR`, `NUMBER`, `DATE` or `TIMESTAMP` key actually arrives as;
- whether that text depends on how the beacon is configured;
- whether the GUID survives the real save → compile → dispatch → stream → upsert path.

This stack shows all three.

## What runs

| service | role |
|---|---|
| `source-oracle` | Oracle Database Free (`gvenzl/oracle-free:23-slim-faststart`), loaded from `oracle-init/01-fixture.sql` |
| `lake-postgres` | the lake (`postgres:16-alpine`) |
| `ultravisor`, `auth-beacon` | the mesh, **built locally** |
| `source-beacon` | databeacon reading Oracle with the **planned settings**: `NumberAsString` on, `TZ=UTC` |
| `source-beacon-numeric` | the same, with `NumberAsString` **off** |
| `source-beacon-chicago` | the same, with `TZ=America/Chicago` |
| `lake-beacon` | databeacon writing Postgres |
| `configs-databeacon` | where the data-mapper keeps saved operations (it must carry this name) |
| `data-mapper` | **built locally**, from the code under test |
| `runner` → `verifier` | one-shot assertions (see below) |

`NumberAsString` sets `oracledb.fetchAsString`, which is process-wide, so each setting needs its own beacon process.

```bash
docker compose up --build -d && docker compose wait verifier
docker compose logs runner verifier      # the verdicts
docker compose down -v                   # always -v: Oracle and Postgres keep state
```

`up -d` returns non-zero if the runner fails (the verifier depends on it completing successfully), and `wait`
returns the verifier's exit code. The `--abort-on-container-exit --exit-code-from verifier` form used by
`aggregate-filter-validation` is racy here: the runner's exit triggers the abort, which reached the verifier as it
finished and turned a passing run into exit 130.

With the images built, a clean run took 35 seconds (2026-12-15). The first build of the four local images and the
Oracle image pull take several minutes. To iterate on one check against a stack that is already up:

```bash
docker compose run --rm -e ONLY_CHECK=C07 runner
docker compose run --rm --no-deps verifier
```

The runner script is bind-mounted, so editing it needs no rebuild. Editing the mapper does:
`docker compose up --build data-mapper`.

The Oracle connection reads as the table owner. A deployment that reads another schema's tables (an `Owner` in the
connection config) also depends on synonyms or grants that this stack doesn't exercise.

## The fixture

Each table isolates one way a key's text can change between Oracle and the hash.

| table | key | what it is there for |
|---|---|---|
| `SHELF_COPY` | `CHAR(17)`, `VARCHAR2(40)`, `NUMBER(4)` | blank padding, leading blanks, `| % / # \ : ? ~`, a tab, a literal `%7C`, and two rows that compose to the same tuple without escaping |
| `SHELF_LABEL` | `VARCHAR2` | `'A1'` and `'A1 '`: distinct in Oracle, one key after trimming |
| `BOOK_EVENT` | `CHAR`, `DATE` | midnight, afternoon, a spring-forward gap and a fall-back repeat (America/Chicago) |
| `BOOK_SCAN` | `TIMESTAMP(6)`, `CHAR(4)` | two rows 7 µs apart |
| `LEDGER_LINE` | `NUMBER(20)`, `NUMBER(10,4)` | `.5`, `12.5`, `-.25`, `100` |
| `LEDGER_BIG` | `NUMBER(20)` | `2^53` and `2^53 + 1` |
| `BOOK_NOTE` | `VARCHAR2` | a NUL byte inside a key |

### Why the expected GUIDs are pinned, not computed

`expected-guids.json` lists the GUID every row must land under. `pin-expected.sh` writes it: each canonical tuple is
written by hand from the rule, and `sha256sum` hashes it. No code is shared with the mapper.

The tuples encode what the driver delivers (node-oracledb 6.10.0 Thin, against this image, 2026-12-15):

| Oracle value | `NumberAsString` on | `NumberAsString` off |
|---|---|---|
| `NUMBER` 0.5 / -0.25 | `".5"` / `"-.25"` (Oracle's text) | `0.5` / `-0.25` → `"0.5"` / `"-0.25"` |
| `NUMBER` 100 | `"100"` | `100` → `"100"` |
| `NUMBER` 2^53 + 1 | `"9007199254740993"` | `9007199254740992`, already rounded, which the rule refuses |

| Oracle value | `TZ=UTC` | `TZ=America/Chicago` |
|---|---|---|
| `DATE` 2024-01-15 00:00 | `2024-01-15T00:00:00.000Z` | `2024-01-15T06:00:00.000Z` |
| `DATE` 2024-03-10 02:30 and 03:30 | two instants | both `2024-03-10T08:30:00.000Z` |
| `TIMESTAMP(6)` …:00.123450 and .123457 | both `…:00.123Z` | both `…:00.123Z`, shifted |

`CHAR` arrives blank-padded to its width in every configuration.

## Checks

**Save-time validation** (`V01`–`V05`). The mapper refuses a malformed `GUIDKey` with HTTP 400 before a run exists:
GUIDKey together with GUIDTemplate, no columns, an unknown rule, a length under 16, a column listed twice.

**Clones** (`C01`–`C15`). Each is saved and run through the REST surface. Each clone has a `RunStamp` on column
`LastRunStamp`, in `Fail` mode unless the table says `Report`. The runner asserts:

- the run's outcome, its pulled count and the stamp count's `Collapsed` figure;
- that the lake table holds exactly the pinned GUID set;
- that every row carries the run's stamp.

| | beacon | table | outcome |
|---|---|---|---|
| C01 | planned | `SHELF_COPY` | 11 of 11, every hard character in a key |
| C02 | planned | `SHELF_LABEL` | 3 pulled, 2 land; the stamp count finds the collision and the run `Failed` |
| C03 | planned | `BOOK_EVENT` | 5 of 5 |
| C04 | planned | `BOOK_SCAN` | `Report` mode: 3 pulled, 2 land, run succeeds with `Collapsed=1` |
| C05 | planned | `LEDGER_LINE` | 4 of 4 |
| C06 | planned | `LEDGER_BIG` | 3 of 3, exact |
| C07 | planned | `BOOK_NOTE` | **known gap**: the NUL row isn't written; run is `Complete` with task errors and `Errors=1`, and its `ErrorLog` gives no reason |
| C08 | numeric | `SHELF_COPY` | the same 11 GUIDs as C01 |
| C09 | numeric | `BOOK_EVENT` | the same 5 GUIDs as C03 |
| C10 | numeric | `LEDGER_LINE` | 4 land, 2 of them under different GUIDs from C05 |
| C11 | numeric | `LEDGER_BIG` | run `Failed`, names `BATCH_NO`, writes nothing |
| C12 | chicago | `SHELF_COPY` | the same 11 GUIDs as C01 |
| C13 | chicago | `BOOK_EVENT` | 5 pulled, 4 land, none sharing a GUID with C03; the spring-forward collision fails the run |
| C14 | chicago | `BOOK_SCAN` | `Report` mode, as C04: 3 pulled, 2 land, `Collapsed=1`, none sharing a GUID with C04 |
| C15 | planned | `SHELF_COPY`, key column misspelled | run `Failed`, names the column, writes nothing |

**Re-runs** (`L01`, `L02`). Re-running C01 changes no row and no ID, and every row takes the new run's stamp. Next, one row is edited and one inserted in
Oracle, and C01 runs again. The edit must land in place (same ID), exactly one row is added, and no other ID moves.

**Which beacon settings move a GUID** (`D01`–`D05`). These compare the GUID sets the three beacons landed for the
same table.

**The verifier** reads the lake in SQL, separately from the runner, and checks:

- every mirror table holds exactly its pinned GUIDs (none missing, extra or duplicated), and its rows all carry one
  run stamp;
- the failed runs wrote nothing;
- data columns land as delivered: padding, blanks and the tab are untouched, because the canonical form is only the
  hash input;
- `NumberAsString` text lands exactly in `numeric` columns, including `.5` and `2^53 + 1`;
- `DATE` values read in UTC keep their wall clock, while values read in America/Chicago land shifted;
- the C02 and C04 pairs merged into one row each (the stamp count reports a collision; it does not prevent one);
- the known gap (C07) is as described above.

Its exit code is the stack's exit code.

### The known gap

C07 asserts today's behaviour, not the behaviour we want. When the lake writer handles NUL, C07 should expect all
three rows to land. Change the expectation then, in the same commit as the fix.

The run stamp count runs after the last write, so a collision has already merged its rows by the time it is found.
`Fail` makes the run fail, so the merge is reported instead of passing silently. It does not keep the second
record.

## What it established (2026-12-15)

- **The GUID is stable across re-runs and survives source edits**, through the real mesh, for every key type in
  the fixture.
- **`NumberAsString` must be decided before the first sync and never changed.** Turning it on changes the hash text
  of every fractional key below 1 (`0.5` → `.5`). With it off, an integer key past 2^53 can't be represented, and
  the run fails rather than mint a wrong GUID. Integer and non-numeric keys are unaffected.
- **The beacon's `TZ` must be pinned before the first sync and never changed.** It moves every `DATE`- and
  `TIMESTAMP`-keyed GUID. It also shifts the stored values themselves. Outside UTC, two distinct `DATE`s an hour
  apart on a spring-forward day become one key.
- **Postgres `numeric` columns accept Oracle's number text** (`.5`, `-.25`, 20-digit integers) exactly.

## Proving it can fail

To show the stack can fail, `escapeKeyToken` in a copy of the mapper was changed to return its input unescaped.
The copy was built through a compose override pointing `data-mapper`'s build context at it. Results (2026-12-15):

- `up -d` exited 1. The runner passed 22 of 27: C01, C08, C12, L02 and D01 failed.
- The verifier, run by hand against that lake, failed 3 of 28. Each `SHELF_COPY` mirror was missing 4 pinned GUIDs
  and held 3 it shouldn't.
- Read through the other two beacons, `SHELF_COPY` landed 10 rows instead of 11: `'S-1|2'+'3'` and `'S-1'+'2|3'`
  hashed the same and silently merged.

To repeat it, put the override file and the copy under your home directory, not `/tmp`: Docker here couldn't see
files under `/tmp`. Afterwards, remove the `guidkey-clone-validation-data-mapper` image so the next run rebuilds
from the real source.

## Related

- Unit coverage of the rule and the compiler/validator: `retold-data-mapper/test/KeyHashGUID_tests.js`,
  `retold-data-mapper/test/CloneStreamGUIDKey_tests.js`; the run stamp: `retold-data-mapper/test/CloneStreamRunStamp_tests.js`
- In-process smoke over SQLite (no Docker): `retold-data-mapper/test/smoke-clonestream-guidkey.js`
- The stack this one is modelled on: `../aggregate-filter-validation`
