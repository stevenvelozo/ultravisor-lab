-- aggregate-filter-validation — independent ground truth.
--
-- The runner asserts against the data-mapper's own run manifests. This asserts
-- against what actually landed in the target table, in SQL, so a reporting bug
-- in the mapper cannot make a broken filter look correct.
--
-- Every expected number here is declared from the fixture's construction rules
-- (see generate-fixture.js), never measured from the source table by repeating
-- the query under test.

USE aggfilter;

CREATE TEMPORARY TABLE ExpectedGroups (Scenario CHAR(3) PRIMARY KEY, GroupCount INT NOT NULL, Note VARCHAR(64));
INSERT INTO ExpectedGroups VALUES
	('S01', 50, 'unfiltered: every distinct pair'),
	('S02', 46, 'Action != DELETE'),
	('S03', 46, 'same predicate, structured spelling'),
	('S04', 46, '(ADD OR UPDATE)'),
	('S05', 10, 'ItemCode IN (I01, I02)'),
	('S06', 17, 'Reviewer IS NULL'),
	('S07', 33, 'Reviewer IS NOT NULL'),
	('S08', 45, 'ItemCode LIKE I0%'),
	('S09', 21, '!= DELETE AND SpecYear >= 2023'),
	('S10', 24, '!= DELETE AND Region IN (NORTH, EAST)'),
	('S11',  0, 'matches nothing'),
	('S12',  0, 'rejected at save — JSON stanza'),
	('S13',  0, 'rejected at save — sort stanza'),
	('S14',  0, 'rejected at save — unknown instruction'),
	('S15',  0, 'rejected at save — both filter forms'),
	('S16',  0, 'rejected by the emitter — injection'),
	('S17',  0, 'rejected by the emitter — HAVING'),
	('S18',  0, 'rejected by the emitter — bad operator'),
	('S19',  0, 'refused — pre-filter beacon (version skew)');

CREATE TEMPORARY TABLE ActualGroups (Scenario CHAR(3) PRIMARY KEY, GroupCount INT NOT NULL, SourceRows INT NOT NULL);
INSERT INTO ActualGroups
	SELECT SUBSTRING_INDEX(GUIDPlanRollup, '_', 1), COUNT(*), COALESCE(SUM(`RowCount`), 0)
	  FROM PlanRollup
	 WHERE Deleted = 0
	 GROUP BY 1;

-- The four pairs that exist only on DELETE rows. Counts alone cannot tell a
-- filter that dropped the right four groups from one that dropped any four.
CREATE TEMPORARY TABLE DeleteOnlyPairs (ItemCode VARCHAR(32), MaterialCode VARCHAR(32));
INSERT INTO DeleteOnlyPairs VALUES ('I03', 'M5'), ('I06', 'M2'), ('I09', 'M4'), ('I10', 'M5');

SELECT '=== groups that reached PlanRollup, per scenario ===' AS ``;

SELECT e.Scenario,
       e.Note,
       e.GroupCount AS Expected,
       COALESCE(a.GroupCount, 0) AS Actual,
       IF(e.GroupCount = COALESCE(a.GroupCount, 0), 'ok', 'MISMATCH') AS Verdict
  FROM ExpectedGroups e
  LEFT JOIN ActualGroups a ON a.Scenario = e.Scenario
 ORDER BY e.Scenario;

-- Each remaining check lands one row in Checks. MySQL cannot reference a
-- TEMPORARY table twice in one statement ("Can't reopen table"), so every
-- check reads ActualGroups exactly once and the verdict reads only Checks.
CREATE TEMPORARY TABLE Checks (Label VARCHAR(64) PRIMARY KEY, Expected INT NOT NULL, Actual INT NOT NULL);

-- A filter has to shrink the set of ROWS feeding the aggregate, not just the
-- number of groups. Only the two scenarios whose row totals follow directly
-- from the fixture rules: 84 rows in the table, 74 of them not DELETE.
INSERT INTO Checks VALUES ('S01 source rows behind the aggregate', 84, COALESCE((SELECT SourceRows FROM ActualGroups WHERE Scenario = 'S01'), 0));
INSERT INTO Checks VALUES ('S02 source rows behind the aggregate', 74, COALESCE((SELECT SourceRows FROM ActualGroups WHERE Scenario = 'S02'), 0));

-- Counts alone cannot tell a filter that dropped the right four groups from
-- one that dropped any four. These are the pairs by name.
INSERT INTO Checks VALUES ('S01 (unfiltered) contains the 4 DELETE-only pairs', 4,
	(SELECT COUNT(*) FROM PlanRollup r JOIN DeleteOnlyPairs d ON d.ItemCode = r.ItemCode AND d.MaterialCode = r.MaterialCode
	  WHERE r.Deleted = 0 AND r.GUIDPlanRollup LIKE 'S01\_%'));
INSERT INTO Checks VALUES ('S02 (filtered) contains none of them', 0,
	(SELECT COUNT(*) FROM PlanRollup r JOIN DeleteOnlyPairs d ON d.ItemCode = r.ItemCode AND d.MaterialCode = r.MaterialCode
	  WHERE r.Deleted = 0 AND r.GUIDPlanRollup LIKE 'S02\_%'));

INSERT INTO Checks VALUES ('scenarios whose group count is wrong', 0,
	(SELECT COUNT(*) FROM ExpectedGroups e LEFT JOIN ActualGroups a ON a.Scenario = e.Scenario
	  WHERE e.GroupCount <> COALESCE(a.GroupCount, 0)));

SELECT '=== checks ===' AS ``;

SELECT Label, Expected, Actual, IF(Expected = Actual, 'ok', 'MISMATCH') AS Verdict FROM Checks;

SELECT '=== verdict ===' AS ``;

SELECT IF(SUM(Expected <> Actual) = 0,
          'ALL CHECKS PASSED',
          CONCAT('CHECKS FAILED — ', SUM(Expected <> Actual), ' check(s): ',
                 GROUP_CONCAT(IF(Expected <> Actual, CONCAT(Label, ' [want ', Expected, ', got ', Actual, ']'), NULL) SEPARATOR '; '))) AS Result
  FROM Checks;
