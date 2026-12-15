-- guidkey-clone-validation — independent ground truth.
--
-- The runner asserts through the data-mapper's REST surface and its manifests.
-- This asserts what actually sits in the lake, in SQL, after the runner exits,
-- so a reporting bug in the mapper cannot make a wrong clone look right.
--
-- The expected GUIDs are the pinned set in expected-guids.json (sha256sum
-- digests). The values checked below are written down by hand from the Oracle
-- fixture, never read back from the source.

\set ON_ERROR_STOP 1
\set expected `cat /lab/expected-guids.json`

CREATE TEMPORARY TABLE expected AS
	SELECT * FROM json_to_recordset(:'expected'::json) AS x("Target" text, "Phase" text, "Tuple" text, "GUID" text);

CREATE TEMPORARY TABLE verdict (check_name text, ok boolean, detail text);

-- Every mirror table holds exactly its pinned GUIDs: none missing, none extra,
-- none twice. 'unstorable' GUIDs are pinned but must not be present.
DO $$
DECLARE
	tmp_target text;
	tmp_missing int;
	tmp_extra int;
	tmp_dupes int;
	tmp_rows int;
	tmp_unstamped int;
	tmp_stamps int;
BEGIN
	FOR tmp_target IN SELECT DISTINCT "Target" FROM expected ORDER BY 1
	LOOP
		EXECUTE format('CREATE TEMPORARY TABLE landed AS SELECT %I AS guid FROM %I WHERE "Deleted" = 0', 'GUID' || tmp_target, tmp_target);
		SELECT count(*) INTO tmp_rows FROM landed;
		SELECT count(*) INTO tmp_missing FROM expected e WHERE e."Target" = tmp_target AND e."Phase" IN ('initial', 'added') AND NOT EXISTS (SELECT 1 FROM landed l WHERE l.guid = e."GUID");
		SELECT count(*) INTO tmp_extra FROM landed l WHERE NOT EXISTS (SELECT 1 FROM expected e WHERE e."Target" = tmp_target AND e."Phase" IN ('initial', 'added') AND e."GUID" = l.guid);
		SELECT count(*) - count(DISTINCT guid) INTO tmp_dupes FROM landed;
		INSERT INTO verdict VALUES (tmp_target || ' holds exactly its pinned GUIDs',
			tmp_missing = 0 AND tmp_extra = 0 AND tmp_dupes = 0,
			tmp_rows || ' rows; missing ' || tmp_missing || ', unexpected ' || tmp_extra || ', duplicated ' || tmp_dupes);
		DROP TABLE landed;
		EXECUTE format('SELECT count(*) FILTER (WHERE coalesce("LastRunStamp", '''') = ''''), count(DISTINCT "LastRunStamp") FROM %I WHERE "Deleted" = 0', tmp_target)
			INTO tmp_unstamped, tmp_stamps;
		IF tmp_rows > 0 THEN
			INSERT INTO verdict VALUES (tmp_target || ' rows all carry one run stamp',
				tmp_unstamped = 0 AND tmp_stamps = 1,
				tmp_unstamped || ' unstamped, ' || tmp_stamps || ' distinct stamp(s)');
		END IF;
	END LOOP;
END $$;

-- Failed runs wrote nothing.
INSERT INTO verdict SELECT 'Mirror_LEDGER_BIG_NUM is empty (integer past 2^53 with NumberAsString off)', count(*) = 0, count(*) || ' rows' FROM "Mirror_LEDGER_BIG_NUM";
INSERT INTO verdict SELECT 'Mirror_SHELF_COPY_BAD is empty (misspelled key column)', count(*) = 0, count(*) || ' rows' FROM "Mirror_SHELF_COPY_BAD";

-- The canonical form is only the hash input: data columns land as delivered.
INSERT INTO verdict SELECT 'CHAR padding and leading blanks are kept in the data column', count(*) = 1, count(*) || ' matching row(s)'
	FROM "Mirror_SHELF_COPY" WHERE "ISBN" = '  0-14-118776-1  ';
INSERT INTO verdict SELECT 'VARCHAR2 trailing blanks are kept in the data column', count(*) = 1, count(*) || ' matching row(s)'
	FROM "Mirror_SHELF_COPY" WHERE "LOCATION" = '  both ends  ';
INSERT INTO verdict SELECT 'a tab inside a key survives', count(*) = 1, count(*) || ' matching row(s)'
	FROM "Mirror_SHELF_COPY" WHERE "LOCATION" = E'Tab\tinside';

-- The source edit and insert between runs.
INSERT INTO verdict SELECT 'the edited title was applied in place', count(*) = 1, count(*) || ' matching row(s)'
	FROM "Mirror_SHELF_COPY" WHERE "ISBN" LIKE '0-441-17271-7%' AND "EDITION" = 1 AND "TITLE" = 'Dune (revised)';
INSERT INTO verdict SELECT 'the row inserted between runs arrived', count(*) = 1, count(*) || ' matching row(s)'
	FROM "Mirror_SHELF_COPY" WHERE "ISBN" LIKE '978-5%' AND "TITLE" = 'Added between runs';

-- NumberAsString text lands in numeric columns exactly.
INSERT INTO verdict SELECT 'Oracle text .5 landed as numeric 0.5', count(*) = 1, count(*) || ' matching row(s)'
	FROM "Mirror_SHELF_COPY" WHERE "PRICE" = 0.5;
INSERT INTO verdict SELECT 'fractional keys landed as 0.5 and -0.25', count(*) = 2, count(*) || ' matching row(s)'
	FROM "Mirror_LEDGER_LINE" WHERE "RATE" IN (0.5, -0.25);
INSERT INTO verdict SELECT '2^53 + 1 landed exactly, distinct from 2^53', count(*) = 2, string_agg("BATCH_NO"::text, ', ' ORDER BY "BATCH_NO")
	FROM "Mirror_LEDGER_BIG" WHERE "BATCH_NO" IN (9007199254740992, 9007199254740993);

-- TZ=UTC keeps DATE wall-clock values; TZ=America/Chicago shifts them.
INSERT INTO verdict SELECT 'DATE values read in UTC land as stored in Oracle', count(*) = 5, count(*) || ' of 5'
	FROM "Mirror_BOOK_EVENT" WHERE "EVENT_AT" IN ('2024-01-15 00:00:00', '2024-07-04 13:45:10', '2024-03-10 02:30:00', '2024-03-10 03:30:00', '2024-11-03 01:30:00');
INSERT INTO verdict SELECT 'DATE values read in America/Chicago land shifted by 5-6 hours, the gap pair merged', count(*) = 4, string_agg("EVENT_AT"::text, ', ' ORDER BY "EVENT_AT")
	FROM "Mirror_BOOK_EVENT_CHI" WHERE "EVENT_AT" IN ('2024-01-15 06:00:00', '2024-07-04 18:45:10', '2024-03-10 08:30:00', '2024-11-03 06:30:00');

-- Collisions the run stamp count caught (C02 failed its run, C04 reported it):
-- the rows still merge, since the count runs after the writes.
INSERT INTO verdict SELECT 'the trailing-blank pair merged into one row (its run failed on the stamp count)', count(*) = 2, count(*) || ' rows from 3 source rows'
	FROM "Mirror_SHELF_LABEL" WHERE "Deleted" = 0;
INSERT INTO verdict SELECT 'the microsecond pair merged; the later write won (its run reported the collision)', count(*) = 1, string_agg("NOTE", ', ')
	FROM "Mirror_BOOK_SCAN" WHERE "SCANNED_AT" = '2024-05-01 10:00:00.123' AND "NOTE" = 'rescan 7 microseconds later';
-- Known gap, asserted as it stands today, until the lake writer handles NUL.
INSERT INTO verdict SELECT 'KNOWN GAP: the NUL-key row is absent, its neighbours present', count(*) = 2, string_agg("NOTE_KEY", ', ' ORDER BY "NOTE_KEY")
	FROM "Mirror_BOOK_NOTE" WHERE "Deleted" = 0;

SELECT CASE WHEN ok THEN '[ok]  ' ELSE '[fail]' END AS result, check_name, detail FROM verdict ORDER BY ok, check_name;

SELECT CASE WHEN bool_and(ok) THEN 'ALL CHECKS PASSED (' || count(*) || ')' ELSE 'CHECKS FAILED: ' || count(*) FILTER (WHERE NOT ok) || ' of ' || count(*) END AS verdict FROM verdict;
