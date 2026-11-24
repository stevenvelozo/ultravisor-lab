#!/usr/bin/env node
'use strict';
/**
 * aggregate-filter-validation — fixture generator.
 *
 * Writes source-init.sql. Run it when the declared spec below changes; the
 * generated SQL is committed so the stack needs no build step.
 *
 *   node generate-fixture.js
 *
 * The dataset is built to satisfy a SPEC, not measured after the fact. Every
 * expected group count in run-aggregate-filter-validation.js is derived by
 * hand from these rules and written down as a constant — an expectation that
 * mirrors the implementation (count the pairs the same way the emitter would)
 * proves nothing, which is exactly how the underlying defect stayed invisible.
 *
 * Rules:
 *   - 10 item codes (I01..I10) x 5 material codes (M1..M5) = 50 distinct pairs.
 *   - 4 pairs appear ONLY on Action='DELETE' rows: p=14, 26, 43, 49.
 *   - The other 46 pairs each get one ADD/UPDATE row, and the first 28 of them
 *     get a second one -> 74 non-DELETE rows.
 *   - 10 DELETE rows: the 4 exclusive pairs, plus 6 on pairs that also have
 *     non-DELETE rows (so they add no new pairs).
 *   - 84 rows total.
 *   - Region / SpecYear / Reviewer are assigned PER PAIR, never per row, so a
 *     filter on any one of them selects a whole number of groups that follows
 *     from the rule rather than from the data:
 *       Region   : p < 25 -> NORTH/EAST alternating, else SOUTH/WEST
 *       SpecYear : 2019/2021/2023/2025 by p % 4
 *       Reviewer : NULL when p % 3 === 0, else a name
 */

const libFs = require('fs');
const libPath = require('path');

const ITEMS     = ['I01', 'I02', 'I03', 'I04', 'I05', 'I06', 'I07', 'I08', 'I09', 'I10'];
const MATERIALS = ['M1', 'M2', 'M3', 'M4', 'M5'];
const DELETE_ONLY_PAIRS = [14, 26, 43, 49];
const DUPLICATE_NON_DELETE_ROWS = 28;
const EXTRA_DELETE_ROWS = 6;

const pairKey = (pIndex) => ({ ItemCode: ITEMS[Math.floor(pIndex / 5)], MaterialCode: MATERIALS[pIndex % 5] });
const regionFor = (pIndex) => (pIndex < 25) ? ((pIndex % 2 === 0) ? 'NORTH' : 'EAST') : ((pIndex % 2 === 0) ? 'SOUTH' : 'WEST');
const specYearFor = (pIndex) => [2019, 2021, 2023, 2025][pIndex % 4];
const reviewerFor = (pIndex) => (pIndex % 3 === 0) ? null : ('REV-' + String((pIndex % 7) + 1).padStart(2, '0'));

const sqlString = (pValue) => (pValue === null) ? 'NULL' : ("'" + String(pValue).replace(/'/g, "''") + "'");

function buildRows()
{
	let tmpRows = [];
	let tmpDeleteOnly = new Set(DELETE_ONLY_PAIRS);
	let tmpSurvivingPairs = [];

	for (let p = 0; p < ITEMS.length * MATERIALS.length; p++)
	{
		if (!tmpDeleteOnly.has(p))
		{
			tmpSurvivingPairs.push(p);
		}
	}

	const push = (pPairIndex, pAction, pQuantity) =>
	{
		let tmpPair = pairKey(pPairIndex);
		tmpRows.push(
			{
				PairIndex: pPairIndex,
				ItemCode: tmpPair.ItemCode,
				MaterialCode: tmpPair.MaterialCode,
				Action: pAction,
				Region: regionFor(pPairIndex),
				SpecYear: specYearFor(pPairIndex),
				Reviewer: reviewerFor(pPairIndex),
				Quantity: pQuantity
			});
	};

	for (let i = 0; i < tmpSurvivingPairs.length; i++)
	{
		push(tmpSurvivingPairs[i], (i % 2 === 0) ? 'ADD' : 'UPDATE', 10 + i);
	}
	for (let i = 0; i < DUPLICATE_NON_DELETE_ROWS; i++)
	{
		push(tmpSurvivingPairs[i], (i % 3 === 0) ? 'UPDATE' : 'ADD', 100 + i);
	}
	for (let i = 0; i < DELETE_ONLY_PAIRS.length; i++)
	{
		push(DELETE_ONLY_PAIRS[i], 'DELETE', 900 + i);
	}
	for (let i = 0; i < EXTRA_DELETE_ROWS; i++)
	{
		push(tmpSurvivingPairs[i], 'DELETE', 950 + i);
	}

	return tmpRows;
}

function assertConstruction(pRows)
{
	const fail = (pMessage) => { console.error('FAIL — ' + pMessage); process.exit(1); };

	if (pRows.length !== 84)
	{
		fail('expected 84 rows, built ' + pRows.length);
	}

	let tmpAllPairs = new Set(pRows.map((r) => r.ItemCode + '|' + r.MaterialCode));
	if (tmpAllPairs.size !== 50)
	{
		fail('expected 50 distinct pairs, built ' + tmpAllPairs.size);
	}

	let tmpSurvivorPairs = new Set(pRows.filter((r) => r.Action !== 'DELETE').map((r) => r.ItemCode + '|' + r.MaterialCode));
	if (tmpSurvivorPairs.size !== 46)
	{
		fail('expected 46 pairs on non-DELETE rows, built ' + tmpSurvivorPairs.size);
	}

	let tmpNonDeleteRows = pRows.filter((r) => r.Action !== 'DELETE').length;
	if (tmpNonDeleteRows !== 74)
	{
		fail('expected 74 non-DELETE rows, built ' + tmpNonDeleteRows);
	}

	// Per-pair attributes must be constant across that pair's rows, or a
	// single-column filter would select a fraction of a group and the declared
	// counts stop being derivable from the rules.
	let tmpSeen = {};
	for (let tmpRow of pRows)
	{
		let tmpKey = tmpRow.ItemCode + '|' + tmpRow.MaterialCode;
		let tmpAttributes = [tmpRow.Region, tmpRow.SpecYear, String(tmpRow.Reviewer)].join('/');
		if (tmpSeen[tmpKey] && tmpSeen[tmpKey] !== tmpAttributes)
		{
			fail('pair ' + tmpKey + ' carries two different attribute sets (' + tmpSeen[tmpKey] + ' vs ' + tmpAttributes + ')');
		}
		tmpSeen[tmpKey] = tmpAttributes;
	}

	console.log('  ✓ 84 rows, 50 distinct pairs, 46 surviving pairs, 74 non-DELETE rows, attributes constant per pair');
}

function renderSQL(pRows)
{
	let tmpValues = pRows.map((r, i) =>
		'\t(' + (i + 1) + ', ' + sqlString('PLAN-' + String(i + 1).padStart(4, '0')) + ', ' +
		sqlString(r.ItemCode) + ', ' + sqlString(r.MaterialCode) + ', ' + sqlString(r.Action) + ', ' +
		sqlString(r.Region) + ', ' + r.SpecYear + ', ' + sqlString(r.Reviewer) + ', ' + r.Quantity.toFixed(3) + ')');

	return `-- aggregate-filter-validation — source + target schema.
-- GENERATED by generate-fixture.js. Edit the generator, not this file.
--
-- One MySQL backs both the source PlanRow table and the target PlanRollup
-- table (a single databeacon connection 'main'), the same single-connection
-- shape unnest-validation uses.
--
-- The dataset reproduces the shape the defect was found in: a customer-
-- maintained plan where rows marked Action='DELETE' must not reach the
-- aggregate. 84 rows / 50 distinct (ItemCode, MaterialCode) pairs, of which
-- 46 appear on a row that is not a DELETE. An aggregate that cannot filter
-- emits 50 groups; one that can emits 46.

CREATE DATABASE IF NOT EXISTS aggfilter CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE aggfilter;

-- SOURCE. \`Action\` is a MySQL keyword on purpose — it exercises the emitter's
-- identifier quoting on the filtered column, not just on the grouped ones.
CREATE TABLE PlanRow
(
\tIDPlanRow    INT PRIMARY KEY,
\tGUIDPlanRow  VARCHAR(36),
\tItemCode     VARCHAR(32) NOT NULL,
\tMaterialCode VARCHAR(32) NOT NULL,
\t\`Action\`      VARCHAR(16) NOT NULL,
\tRegion       VARCHAR(16) NOT NULL,
\tSpecYear     INT NOT NULL,
\tReviewer     VARCHAR(32) NULL,
\tQuantity     DECIMAL(12,3) NOT NULL,
\tKEY IX_PlanRow_Group (ItemCode, MaterialCode)
) ENGINE=InnoDB;

INSERT INTO PlanRow (IDPlanRow, GUIDPlanRow, ItemCode, MaterialCode, \`Action\`, Region, SpecYear, Reviewer, Quantity) VALUES
${tmpValues.join(',\n')};

-- TARGET. Every scenario writes here under its own GUID prefix (S01_, S02_, …)
-- so one table carries all of them and each is countable on its own.
CREATE TABLE PlanRollup
(
\tIDPlanRollup   INT AUTO_INCREMENT PRIMARY KEY,
\tGUIDPlanRollup VARCHAR(64),
\tCreateDate     DATETIME NULL,
\tUpdateDate     DATETIME NULL,
\tDeleted        TINYINT NOT NULL DEFAULT 0,
\tItemCode       VARCHAR(32),
\tMaterialCode   VARCHAR(32),
\tRowCount       INT,
\tQuantitySum    DECIMAL(16,3),
\tUNIQUE KEY UX_PlanRollup_GUID (GUIDPlanRollup)
) ENGINE=InnoDB;
`;
}

let tmpRows = buildRows();
console.log('=== aggregate-filter-validation fixture ===');
assertConstruction(tmpRows);
let tmpPath = libPath.join(__dirname, 'source-init.sql');
libFs.writeFileSync(tmpPath, renderSQL(tmpRows));
console.log('  ✓ wrote ' + tmpPath);
