#!/usr/bin/env node
'use strict';
/* eslint brace-style: ["error", "allman"] */
/**
 * guidkey-clone-validation — one-shot stack runner.
 *
 * Clones keyless Oracle tables into a Postgres lake as data-mapper
 * PassthroughClone operations whose GUID comes from
 * OperationConfiguration.GUIDKey, talking to the data-mapper's REST surface
 * the way an operator would: save the operation, run it, read the manifest.
 *
 * What it proves, in order:
 *   1. Save-time validation refuses a malformed GUIDKey with HTTP 400.
 *   2. Every source row lands under the GUID pinned in expected-guids.json
 *      (digests from sha256sum, not from this code or the mapper's).
 *   3. Re-running changes nothing: same rows, same IDs.
 *   4. A source edit updates its row in place and a source insert adds one row.
 *   5. Which beacon settings move a GUID. The same Oracle data is read through
 *      three beacons: NumberAsString on + TZ=UTC (the planned settings),
 *      NumberAsString off, and TZ=America/Chicago.
 *   6. Where today's behaviour is a known gap, the gap is asserted as it is, so
 *      a change in it shows up here.
 *
 * Every expectation is declared. Nothing is derived by running the code under
 * test or by measuring the source the way the implementation would.
 */

const libHttp = require('http');
const libFs = require('fs');
const libPath = require('path');
const libOracle = require('oracledb');
const libPg = require('pg');

const MAPPER_BASE = process.env.MAPPER_BASE || 'http://data-mapper:8395';
const SCOPE = process.env.SEED_SCOPE || 'guidkey-clone-validation';
const READY_RETRIES = parseInt(process.env.READY_RETRIES || '150', 10);
const READY_DELAY_MS = parseInt(process.env.READY_DELAY_MS || '2000', 10);
const RUN_TIMEOUT_MS = parseInt(process.env.RUN_TIMEOUT_MS || '300000', 10);
const ONLY = process.env.ONLY_CHECK || '';

const ORACLE = { user: 'LABSRC', password: 'LabSrc1234', connectString: (process.env.ORACLE_HOST || 'source-oracle') + ':1521/FREEPDB1' };
const LAKE = { host: process.env.LAKE_HOST || 'lake-postgres', port: 5432, user: 'postgres', password: 'lake1234567890', database: 'lake' };

const GUID_PREFIX = 'BK_';
const STAMP_COLUMN = 'LastRunStamp';
const EXPECTED = JSON.parse(libFs.readFileSync(libPath.join(__dirname, 'expected-guids.json'), 'utf8'));

const BEACON_PLANNED = 'source-beacon';
const BEACON_NUMERIC = 'source-beacon-numeric';
const BEACON_CHICAGO = 'source-beacon-chicago';
const BEACON_LAKE = 'lake-beacon';
const SOURCE_CONN = 'source';
const LAKE_CONN = 'lake';

// ── The source tables, restated ─────────────────────────────────────────
// Key columns in primary-key order; the lake column type for every column.
const TABLES =
{
	SHELF_COPY:
	{
		Key: [ 'ISBN', 'LOCATION', 'EDITION' ],
		Columns: [ [ 'ISBN', 'String', '40' ], [ 'LOCATION', 'String', '40' ], [ 'EDITION', 'Integer', 'int' ], [ 'TITLE', 'String', '200' ], [ 'PRICE', 'Decimal', '8,2' ] ]
	},
	SHELF_LABEL:
	{
		Key: [ 'LABEL' ],
		Columns: [ [ 'LABEL', 'String', '40' ], [ 'NOTE', 'String', '80' ] ]
	},
	BOOK_EVENT:
	{
		Key: [ 'ISBN', 'EVENT_AT' ],
		Columns: [ [ 'ISBN', 'String', '40' ], [ 'EVENT_AT', 'DateTime', 'Default' ], [ 'NOTE', 'String', '80' ] ]
	},
	BOOK_SCAN:
	{
		Key: [ 'SCANNED_AT', 'STATION' ],
		Columns: [ [ 'SCANNED_AT', 'DateTime', 'Default' ], [ 'STATION', 'String', '8' ], [ 'NOTE', 'String', '80' ] ]
	},
	LEDGER_LINE:
	{
		Key: [ 'BATCH_NO', 'RATE' ],
		Columns: [ [ 'BATCH_NO', 'Decimal', '20,0' ], [ 'RATE', 'Decimal', '10,4' ], [ 'MEMO', 'String', '40' ] ]
	},
	LEDGER_BIG:
	{
		Key: [ 'BATCH_NO' ],
		Columns: [ [ 'BATCH_NO', 'Decimal', '20,0' ], [ 'MEMO', 'String', '40' ] ]
	},
	BOOK_NOTE:
	{
		Key: [ 'NOTE_KEY' ],
		Columns: [ [ 'NOTE_KEY', 'String', '40' ], [ 'BODY', 'String', '80' ] ]
	}
};

// ── The clones ──────────────────────────────────────────────────────────
// Outcome 'complete', 'partial' (the run flags task errors and reports Errors
// rows unwritten), 'collapsed' (every row was written, then the run stamp's
// count found records sharing a GUID and failed the run) or 'failed' (stopped
// before writing); Pulled is the source row count the run must report;
// Collapsed is what the stamp count must find (0 unless given); OnCollision is
// the clone's RunStamp mode (Fail unless given); the landed GUID set must equal
// expected-guids.json for the Target (phase 'initial').
const CLONES =
[
	{
		Key: 'C01', Beacon: BEACON_PLANNED, Source: 'SHELF_COPY', Target: 'Mirror_SHELF_COPY',
		Name: 'composite CHAR / VARCHAR2 / NUMBER key with separators, escapes, blanks and a tab',
		Outcome: 'complete', Pulled: 11
	},
	{
		Key: 'C02', Beacon: BEACON_PLANNED, Source: 'SHELF_LABEL', Target: 'Mirror_SHELF_LABEL',
		Name: 'two keys that differ only by a trailing blank: the run stamp count fails the run',
		Note: 'both rows hash to one GUID and the second upserts over the first; the end-of-run count finds 2 stamped rows for 3 written and fails the run, naming the collision.',
		Outcome: 'collapsed', Pulled: 3, Collapsed: 1, ExpectedError: /3 records were written but only 2 rows carry this run's stamp: 1 record\(s\) shared a GUID/
	},
	{
		Key: 'C03', Beacon: BEACON_PLANNED, Source: 'BOOK_EVENT', Target: 'Mirror_BOOK_EVENT',
		Name: 'DATE key read in UTC, across both DST edges',
		Outcome: 'complete', Pulled: 5
	},
	{
		Key: 'C04', Beacon: BEACON_PLANNED, Source: 'BOOK_SCAN', Target: 'Mirror_BOOK_SCAN',
		Name: 'TIMESTAMP(6) key with two rows 7 microseconds apart: Report mode counts the collision',
		Note: 'the beacon delivers milliseconds, so the two rows share a GUID; in Report mode the run completes and reports Collapsed=1.',
		Outcome: 'complete', Pulled: 3, OnCollision: 'Report', Collapsed: 1
	},
	{
		Key: 'C05', Beacon: BEACON_PLANNED, Source: 'LEDGER_LINE', Target: 'Mirror_LEDGER_LINE',
		Name: 'fractional NUMBER keys as Oracle text (.5, -.25)',
		Outcome: 'complete', Pulled: 4
	},
	{
		Key: 'C06', Beacon: BEACON_PLANNED, Source: 'LEDGER_BIG', Target: 'Mirror_LEDGER_BIG',
		Name: 'integer keys at and past 2^53, exact as text',
		Outcome: 'complete', Pulled: 3
	},
	{
		Key: 'C07', Beacon: BEACON_PLANNED, Source: 'BOOK_NOTE', Target: 'Mirror_BOOK_NOTE',
		Name: 'NUL byte inside a key',
		Note: 'KNOWN GAP: the GUID is fine (a hash), but Postgres text cannot hold the key column itself. The row is not written; the run ends Complete with task errors and Errors=1, and its ErrorLog carries no reason. The lake writer has to encode or strip NUL before this table syncs.',
		Outcome: 'partial', Pulled: 3, Errors: 1
	},
	{
		Key: 'C08', Beacon: BEACON_NUMERIC, Source: 'SHELF_COPY', Target: 'Mirror_SHELF_COPY_NUM',
		Name: 'NumberAsString off: an integer key part does not move the GUID',
		Outcome: 'complete', Pulled: 11
	},
	{
		Key: 'C09', Beacon: BEACON_NUMERIC, Source: 'BOOK_EVENT', Target: 'Mirror_BOOK_EVENT_NUM',
		Name: 'NumberAsString off: a DATE key does not move the GUID',
		Outcome: 'complete', Pulled: 5
	},
	{
		Key: 'C10', Beacon: BEACON_NUMERIC, Source: 'LEDGER_LINE', Target: 'Mirror_LEDGER_LINE_NUM',
		Name: 'NumberAsString off: fractional keys below one hash as 0.5 / -0.25',
		Outcome: 'complete', Pulled: 4
	},
	{
		Key: 'C11', Beacon: BEACON_NUMERIC, Source: 'LEDGER_BIG', Target: 'Mirror_LEDGER_BIG_NUM',
		Name: 'NumberAsString off: an integer past 2^53 stops the run before it writes',
		Outcome: 'failed', ExpectedError: /BATCH_NO/
	},
	{
		Key: 'C12', Beacon: BEACON_CHICAGO, Source: 'SHELF_COPY', Target: 'Mirror_SHELF_COPY_CHI',
		Name: 'TZ=America/Chicago: a table with no temporal key does not move',
		Outcome: 'complete', Pulled: 11
	},
	{
		Key: 'C13', Beacon: BEACON_CHICAGO, Source: 'BOOK_EVENT', Target: 'Mirror_BOOK_EVENT_CHI',
		Name: 'TZ=America/Chicago: every DATE-keyed GUID moves, and the spring-forward pair collides and fails the run',
		Outcome: 'collapsed', Pulled: 5, Collapsed: 1, ExpectedError: /5 records were written but only 4 rows carry this run's stamp/
	},
	{
		Key: 'C14', Beacon: BEACON_CHICAGO, Source: 'BOOK_SCAN', Target: 'Mirror_BOOK_SCAN_CHI',
		Name: 'TZ=America/Chicago: every TIMESTAMP-keyed GUID moves (Report mode, as C04)',
		Outcome: 'complete', Pulled: 3, OnCollision: 'Report', Collapsed: 1
	},
	{
		Key: 'C15', Beacon: BEACON_PLANNED, Source: 'SHELF_COPY', Target: 'Mirror_SHELF_COPY_BAD',
		Name: 'a key column the source lacks fails the run and writes nothing',
		GUIDKeyColumns: [ 'ISBN', 'LOCATION', 'EDITON' ],
		Outcome: 'failed', ExpectedError: /EDITON/
	}
];

// ── Save-time validation, through the REST surface ───────────────────────
const SAVE_REJECTS =
[
	{ Key: 'V01', Name: 'GUIDKey and GUIDTemplate together', Config: { GUIDKey: { Columns: [ 'ISBN' ] }, GUIDTemplate: 'X_{~D:Record.ISBN~}' }, ExpectedError: /not both/ },
	{ Key: 'V02', Name: 'GUIDKey with no columns', Config: { GUIDKey: { Columns: [] } }, ExpectedError: /non-empty array/ },
	{ Key: 'V03', Name: 'GUIDKey with an unknown rule', Config: { GUIDKey: { Columns: [ 'ISBN' ], Rule: 'md5' } }, ExpectedError: /not a known rule/ },
	{ Key: 'V04', Name: 'GUIDKey shorter than 16 hex characters', Config: { GUIDKey: { Columns: [ 'ISBN' ], Length: 8 } }, ExpectedError: /16 to 64/ },
	{ Key: 'V05', Name: 'GUIDKey listing a column twice', Config: { GUIDKey: { Columns: [ 'ISBN', 'ISBN' ] } }, ExpectedError: /more than once/ }
];

// ── Plumbing ────────────────────────────────────────────────────────────

/**
 * One JSON request to the data-mapper.
 *
 * @param {string} pMethod - HTTP method
 * @param {string} pPath - path under MAPPER_BASE
 * @param {object} [pBody] - JSON body
 * @param {number} [pTimeoutMs] - request timeout
 *
 * @return {Promise<{ status: number, body: any }>} the response
 */
function request(pMethod, pPath, pBody, pTimeoutMs)
{
	let tmpUrl = new URL(MAPPER_BASE + pPath);
	let tmpData = pBody ? JSON.stringify(pBody) : '';
	let tmpHeaders = { 'Content-Type': 'application/json' };
	if (tmpData)
	{
		tmpHeaders['Content-Length'] = Buffer.byteLength(tmpData);
	}
	return new Promise((pResolve, pReject) =>
	{
		let tmpReq = libHttp.request(
			{ hostname: tmpUrl.hostname, port: tmpUrl.port, path: tmpUrl.pathname + tmpUrl.search, method: pMethod, headers: tmpHeaders },
			(pRes) =>
			{
				let tmpBuf = '';
				pRes.on('data', (pChunk) =>
				{
					tmpBuf += pChunk;
				});
				pRes.on('end', () =>
				{
					let tmpJson = null;
					try
					{
						tmpJson = JSON.parse(tmpBuf);
					}
					catch (pErr)
					{
						tmpJson = null;
					}
					pResolve({ status: pRes.statusCode, body: (tmpJson !== null) ? tmpJson : tmpBuf });
				});
			});
		tmpReq.on('error', pReject);
		tmpReq.setTimeout(pTimeoutMs || 60000, () =>
		{
			tmpReq.destroy(new Error('request timed out: ' + pMethod + ' ' + pPath));
		});
		if (tmpData)
		{
			tmpReq.write(tmpData);
		}
		tmpReq.end();
	});
}

function sleep(pMs)
{
	return new Promise((pResolve) =>
	{
		setTimeout(pResolve, pMs);
	});
}

/**
 * Wait until the mapper has provisioned a named connection on a beacon.
 *
 * @param {string} pBeacon - beacon name
 * @param {string} pConn - connection name
 *
 * @return {Promise<number>} the IDBeaconConnection
 */
async function waitForConnection(pBeacon, pConn)
{
	for (let i = 0; i < READY_RETRIES; i++)
	{
		try
		{
			let tmpRes = await request('GET', '/mapper/beacon/' + encodeURIComponent(pBeacon) + '/connections');
			let tmpConns = (tmpRes.body && tmpRes.body.Connections) || [];
			let tmpMatch = tmpConns.find((pC) => pC && pC.Name === pConn);
			if (tmpMatch && tmpMatch.IDBeaconConnection)
			{
				return tmpMatch.IDBeaconConnection;
			}
		}
		catch (pErr)
		{
			// the mapper is not up yet
		}
		if (i % 10 === 0)
		{
			console.log('  waiting for connection "' + pConn + '" on ' + pBeacon + '…');
		}
		await sleep(READY_DELAY_MS);
	}
	throw new Error('connection "' + pConn + '" on ' + pBeacon + ' did not appear');
}

/**
 * Introspect a beacon connection and enable an endpoint per table.
 *
 * @param {string} pBeacon - beacon name
 * @param {number} pConnId - IDBeaconConnection
 * @param {Array<string>} pTables - tables to enable
 */
async function enableTables(pBeacon, pConnId, pTables)
{
	let tmpIntro = await request('POST', '/mapper/beacon/' + encodeURIComponent(pBeacon) + '/introspect', { IDBeaconConnection: pConnId }, 120000);
	if (tmpIntro.status >= 300)
	{
		throw new Error('introspect ' + pBeacon + ' failed: HTTP ' + tmpIntro.status + ' ' + JSON.stringify(tmpIntro.body).slice(0, 300));
	}
	for (let tmpTable of pTables)
	{
		let tmpRes = await request('POST', '/mapper/admin/enable-endpoint', { BeaconName: pBeacon, IDBeaconConnection: pConnId, TableName: tmpTable });
		let tmpMsg = String((tmpRes.body && tmpRes.body.Error) || '');
		if (tmpRes.status >= 300 && !/already|enabled/i.test(tmpMsg))
		{
			throw new Error('enable ' + pBeacon + '/' + tmpTable + ' failed: HTTP ' + tmpRes.status + ' ' + JSON.stringify(tmpRes.body).slice(0, 300));
		}
	}
}

/**
 * The lake schema for one mirror table: meadow's audit columns, then every
 * source column under its source name.
 *
 * @param {string} pTarget - lake table name
 * @param {string} pSource - source table name
 *
 * @return {object} one EnsureSchema table descriptor
 */
function lakeTableFor(pTarget, pSource)
{
	let tmpSchema =
	[
		{ Column: 'ID' + pTarget, Type: 'AutoIdentity', Size: 'Default' },
		{ Column: 'GUID' + pTarget, Type: 'AutoGUID', Size: '64' },
		{ Column: 'CreateDate', Type: 'CreateDate', Size: 'Default' },
		{ Column: 'CreatingIDUser', Type: 'CreateIDUser', Size: 'int' },
		{ Column: 'UpdateDate', Type: 'UpdateDate', Size: 'Default' },
		{ Column: 'UpdatingIDUser', Type: 'UpdateIDUser', Size: 'int' },
		{ Column: 'Deleted', Type: 'Deleted', Size: 'Default' },
		{ Column: 'DeleteDate', Type: 'DeleteDate', Size: 'Default' },
		{ Column: 'DeletingIDUser', Type: 'DeleteIDUser', Size: 'int' },
		{ Column: STAMP_COLUMN, Type: 'String', Size: '128' }
	];
	for (let tmpCol of TABLES[pSource].Columns)
	{
		tmpSchema.push({ Column: tmpCol[0], Type: tmpCol[1], Size: tmpCol[2] });
	}
	return { Scope: pTarget, DefaultIdentifier: 'ID' + pTarget, Domain: 'Default', Schema: tmpSchema };
}

function operationFor(pHash, pName, pBeacon, pSource, pTarget, pConfig)
{
	return {
		Hash: pHash,
		Name: pName,
		OperationType: 'PassthroughClone',
		SourceBeaconName: pBeacon, SourceConnectionHash: SOURCE_CONN, SourceEntity: pSource,
		TargetBeaconName: BEACON_LAKE, TargetConnectionHash: LAKE_CONN, TargetTable: pTarget,
		Scope: SCOPE, DependsOn: [],
		OperationConfiguration: pConfig
	};
}

async function resolveOpId(pHash)
{
	let tmpRes = await request('GET', '/mapper/operations?scope=' + encodeURIComponent(SCOPE));
	let tmpOps = (tmpRes.body && tmpRes.body.Operations) || [];
	let tmpMatch = tmpOps.find((pOp) => pOp && pOp.Hash === pHash);
	return tmpMatch ? tmpMatch.IDOperationConfig : 0;
}

/**
 * Collect every string that looks like an error or a log line, anywhere in a
 * response or manifest (some layers arrive JSON-encoded).
 *
 * @param {any} pBody - response body or manifest
 *
 * @return {string} the joined text
 */
function collectErrorText(pBody)
{
	let tmpParts = [];
	let tmpSeen = new Set();
	function scan(pObj)
	{
		if (!pObj || typeof pObj !== 'object' || tmpSeen.has(pObj))
		{
			return;
		}
		tmpSeen.add(pObj);
		for (let tmpKey of Object.keys(pObj))
		{
			let tmpVal = pObj[tmpKey];
			if (typeof tmpVal === 'string')
			{
				if (/error|message|log/i.test(tmpKey))
				{
					tmpParts.push(tmpVal);
				}
				if (/^[[{]/.test(tmpVal))
				{
					try
					{
						scan(JSON.parse(tmpVal));
					}
					catch (pErr)
					{
						// not a nested JSON payload
					}
				}
			}
			else if (tmpVal && typeof tmpVal === 'object')
			{
				scan(tmpVal);
			}
		}
	}
	scan(pBody);
	return tmpParts.join(' | ');
}

/**
 * Find the CloneStream node's Outputs in a manifest.
 *
 * @param {object} pManifest - run manifest
 *
 * @return {object|null} { Pulled, Written, Errors, ErrorLog, … } or null
 */
function findCloneOutputs(pManifest)
{
	let tmpFound = null;
	let tmpSeen = new Set();
	function scan(pObj)
	{
		if (!pObj || typeof pObj !== 'object' || tmpSeen.has(pObj))
		{
			return;
		}
		tmpSeen.add(pObj);
		if (typeof pObj.Pulled === 'number' && typeof pObj.Written === 'number')
		{
			tmpFound = pObj;
		}
		for (let tmpKey of Object.keys(pObj))
		{
			let tmpVal = pObj[tmpKey];
			if (typeof tmpVal === 'string' && /^[[{]/.test(tmpVal))
			{
				try
				{
					scan(JSON.parse(tmpVal));
				}
				catch (pErr)
				{
					// not a nested JSON payload
				}
			}
			else if (tmpVal && typeof tmpVal === 'object')
			{
				scan(tmpVal);
			}
		}
	}
	scan(pManifest.TaskOutputs || pManifest);
	return tmpFound;
}

/**
 * Save (or re-save) a clone operation and run it to a terminal state.
 *
 * @param {object} pOperation - the operation body
 *
 * @return {Promise<object>} { Saved, SaveStatus, SaveError, Ok, Status, Outputs, ErrorText }
 */
async function saveAndRun(pOperation)
{
	let tmpPost = await request('POST', '/mapper/operations', pOperation);
	if (tmpPost.status < 200 || tmpPost.status >= 300)
	{
		return { Saved: false, SaveStatus: tmpPost.status, SaveError: String((tmpPost.body && (tmpPost.body.Error || tmpPost.body.Message)) || JSON.stringify(tmpPost.body)) };
	}
	let tmpId = await resolveOpId(pOperation.Hash);
	if (!tmpId)
	{
		throw new Error('could not resolve IDOperationConfig for ' + pOperation.Hash);
	}
	let tmpRun = await request('POST', '/mapper/uv/run-operation/' + tmpId, {}, RUN_TIMEOUT_MS);
	let tmpBody = tmpRun.body || {};
	let tmpManifest = {};
	if (tmpBody.RunHash)
	{
		let tmpRes = await request('GET', '/mapper/uv/manifest/' + encodeURIComponent(tmpBody.RunHash));
		if (tmpRes.status < 300 && tmpRes.body && typeof tmpRes.body === 'object')
		{
			tmpManifest = tmpRes.body;
		}
	}
	return {
		Saved: true,
		Ok: tmpRun.status >= 200 && tmpRun.status < 300 && tmpBody.Success === true && !tmpBody.HasTaskErrors,
		Status: tmpManifest.Status || tmpBody.Status || ('HTTP ' + tmpRun.status),
		Outputs: findCloneOutputs(tmpManifest) || {},
		ErrorText: collectErrorText(tmpManifest) + ' ' + collectErrorText(tmpBody)
	};
}

// ── The lake, read directly ─────────────────────────────────────────────

let _Lake = null;

/**
 * Live rows in a mirror table, keyed by GUID.
 *
 * @param {string} pTarget - lake table
 *
 * @return {Promise<Map<string, object>>} GUID → row
 */
async function lakeRows(pTarget)
{
	let tmpRes = await _Lake.query(`SELECT * FROM "${pTarget}" WHERE "Deleted" = 0 OR "Deleted" IS NULL`);
	let tmpMap = new Map();
	for (let tmpRow of tmpRes.rows)
	{
		let tmpGUID = tmpRow['GUID' + pTarget];
		if (tmpMap.has(tmpGUID))
		{
			tmpMap.set(tmpGUID + '#dup' + tmpMap.size, tmpRow);
		}
		else
		{
			tmpMap.set(tmpGUID, tmpRow);
		}
	}
	return tmpMap;
}

/**
 * Every live row in a mirror table must carry one and the same run stamp: the
 * run's, when the run reported it.
 *
 * @param {string} pTarget - lake table
 * @param {string|null} pStamp - the stamp the run reported, or null when the run failed after writing
 *
 * @return {Promise<Array<string>>} problems, empty when every row carries it
 */
async function compareStamps(pTarget, pStamp)
{
	let tmpStamps = new Set([ ...(await lakeRows(pTarget)).values() ].map((pRow) => pRow[STAMP_COLUMN] || ''));
	if (tmpStamps.has(''))
	{
		return [ 'row(s) without a run stamp' ];
	}
	if (tmpStamps.size > 1)
	{
		return [ tmpStamps.size + ' different run stamps in one run\'s rows: ' + [ ...tmpStamps ].slice(0, 3).join(', ') ];
	}
	if ((pStamp !== null) && !tmpStamps.has(pStamp))
	{
		return [ 'the rows carry stamp ' + [ ...tmpStamps ].join(', ') + ', the run reported ' + pStamp ];
	}
	return [];
}

function expectedGUIDs(pTarget, pPhases)
{
	return new Set(EXPECTED.filter((pE) => pE.Target === pTarget && pPhases.indexOf(pE.Phase) >= 0).map((pE) => pE.GUID));
}

function setDiff(pA, pB)
{
	return [ ...pA ].filter((pX) => !pB.has(pX));
}

// ── Results ─────────────────────────────────────────────────────────────

const RESULTS = [];

function record(pKey, pName, pOk, pDetail)
{
	RESULTS.push({ Key: pKey, Name: pName, Ok: pOk, Detail: pDetail });
	console.log((pOk ? '[ok]   ' : '[fail] ') + pKey + ' ' + pName + (pDetail ? ' — ' + pDetail : ''));
}

function selected(pKey)
{
	return !ONLY || ONLY.split(',').indexOf(pKey) >= 0;
}

/**
 * Compare a mirror table's live GUIDs with the pinned set.
 *
 * @param {string} pTarget - lake table
 * @param {Array<string>} pPhases - expected-guids phases to include
 *
 * @return {Promise<Array<string>>} problems, empty when the sets match
 */
async function compareLanded(pTarget, pPhases)
{
	let tmpLanded = await lakeRows(pTarget);
	let tmpLandedSet = new Set(tmpLanded.keys());
	let tmpExpected = expectedGUIDs(pTarget, pPhases);
	let tmpProblems = [];
	let tmpMissing = setDiff(tmpExpected, tmpLandedSet);
	let tmpExtra = setDiff(tmpLandedSet, tmpExpected);
	if (tmpMissing.length > 0)
	{
		tmpProblems.push(tmpMissing.length + ' pinned GUID(s) missing: ' + tmpMissing.slice(0, 3).join(', '));
	}
	if (tmpExtra.length > 0)
	{
		tmpProblems.push(tmpExtra.length + ' unexpected GUID(s): ' + tmpExtra.slice(0, 3).join(', '));
	}
	return tmpProblems;
}

async function runClone(pClone)
{
	let tmpConfig =
	{
		Entity: pClone.Target,
		GUIDKey: { Columns: pClone.GUIDKeyColumns || TABLES[pClone.Source].Key, Prefix: GUID_PREFIX },
		RunStamp: { Column: STAMP_COLUMN, OnCollision: pClone.OnCollision || 'Fail' },
		SortField: TABLES[pClone.Source].Key.join(','),
		BatchSize: 500
	};
	let tmpRun = await saveAndRun(operationFor('guidkey-' + pClone.Key.toLowerCase(), pClone.Key + ' ' + pClone.Name, pClone.Beacon, pClone.Source, pClone.Target, tmpConfig));
	if (!tmpRun.Saved)
	{
		return record(pClone.Key, pClone.Name, false, 'the mapper refused to save it: HTTP ' + tmpRun.SaveStatus + ' ' + tmpRun.SaveError.slice(0, 240));
	}

	if (pClone.Outcome === 'failed')
	{
		let tmpLanded = await lakeRows(pClone.Target);
		let tmpProblems = [];
		if (tmpRun.Ok)
		{
			tmpProblems.push('the run SUCCEEDED (' + tmpRun.Status + ')');
		}
		if (!pClone.ExpectedError.test(tmpRun.ErrorText))
		{
			tmpProblems.push('the error does not match ' + pClone.ExpectedError + ': ' + tmpRun.ErrorText.slice(0, 240));
		}
		if (tmpLanded.size !== 0)
		{
			tmpProblems.push(tmpLanded.size + ' row(s) were written');
		}
		return record(pClone.Key, pClone.Name, tmpProblems.length === 0, tmpProblems.length ? tmpProblems.join('; ') : 'run ' + tmpRun.Status + ', nothing written');
	}

	let tmpProblems = [];
	if (pClone.Outcome === 'collapsed')
	{
		if (tmpRun.Ok)
		{
			tmpProblems.push('the run SUCCEEDED (' + tmpRun.Status + ') although records shared a GUID');
		}
		if (!pClone.ExpectedError.test(tmpRun.ErrorText))
		{
			tmpProblems.push('the error does not match ' + pClone.ExpectedError + ': ' + tmpRun.ErrorText.slice(0, 240));
		}
	}
	else if (pClone.Outcome === 'partial')
	{
		if (tmpRun.Ok)
		{
			tmpProblems.push('the run reported a clean success despite a row it could not write');
		}
		if (tmpRun.Outputs.Errors !== pClone.Errors)
		{
			tmpProblems.push('the clone reported Errors=' + tmpRun.Outputs.Errors + ', expected ' + pClone.Errors);
		}
	}
	else if (!tmpRun.Ok)
	{
		tmpProblems.push('run did not complete cleanly (' + tmpRun.Status + '): ' + tmpRun.ErrorText.slice(0, 240));
	}
	if ((pClone.Outcome !== 'collapsed') && (tmpRun.Outputs.Pulled !== pClone.Pulled))
	{
		tmpProblems.push('pulled ' + tmpRun.Outputs.Pulled + ', expected ' + pClone.Pulled);
	}
	if ((pClone.Outcome !== 'collapsed') && (tmpRun.Outputs.Collapsed !== (pClone.Collapsed || 0)))
	{
		tmpProblems.push('the stamp count reported Collapsed=' + tmpRun.Outputs.Collapsed + ', expected ' + (pClone.Collapsed || 0));
	}
	tmpProblems = tmpProblems.concat(await compareLanded(pClone.Target, [ 'initial' ]));
	tmpProblems = tmpProblems.concat(await compareStamps(pClone.Target, (pClone.Outcome === 'collapsed') ? null : tmpRun.Outputs.RunStamp));
	if (tmpProblems.length > 0 && tmpRun.Outputs.Errors)
	{
		tmpProblems.push('clone outputs: Errors=' + tmpRun.Outputs.Errors + ' ErrorLog=' + JSON.stringify(tmpRun.Outputs.ErrorLog || []).slice(0, 400));
	}
	let tmpLandedCount = (await lakeRows(pClone.Target)).size;
	return record(pClone.Key, pClone.Name, tmpProblems.length === 0,
		tmpProblems.length ? tmpProblems.join('; ')
			: (pClone.Outcome === 'collapsed')
				? ('run ' + tmpRun.Status + ' as expected, ' + tmpLandedCount + ' row(s) landed under the pinned GUIDs' + (pClone.Note ? ' — ' + pClone.Note : ''))
				: ('pulled ' + tmpRun.Outputs.Pulled + ', wrote ' + tmpRun.Outputs.Written + ', ' + tmpRun.Outputs.Stamped + ' stamped, collapsed ' + tmpRun.Outputs.Collapsed + ', ' + tmpLandedCount + ' row(s) landed under the pinned GUIDs' + (pClone.Note ? ' — ' + pClone.Note : '')));
}

async function runSaveReject(pCase)
{
	let tmpConfig = Object.assign({ Entity: 'Mirror_SHELF_COPY_BAD', SortField: 'ISBN' }, pCase.Config);
	let tmpRes = await request('POST', '/mapper/operations', operationFor('guidkey-' + pCase.Key.toLowerCase(), pCase.Key + ' ' + pCase.Name, BEACON_PLANNED, 'SHELF_COPY', 'Mirror_SHELF_COPY_BAD', tmpConfig));
	let tmpMessage = String((tmpRes.body && (tmpRes.body.Error || tmpRes.body.Message)) || JSON.stringify(tmpRes.body));
	if (tmpRes.status >= 200 && tmpRes.status < 300)
	{
		return record(pCase.Key, pCase.Name, false, 'the mapper SAVED it');
	}
	if (tmpRes.status !== 400 || !pCase.ExpectedError.test(tmpMessage))
	{
		return record(pCase.Key, pCase.Name, false, 'HTTP ' + tmpRes.status + ', message did not match ' + pCase.ExpectedError + ': ' + tmpMessage.slice(0, 200));
	}
	return record(pCase.Key, pCase.Name, true, 'HTTP 400 at save');
}

/**
 * Re-runs and source changes on SHELF_COPY through the planned beacon.
 */
async function runLifecycle()
{
	let tmpClone = CLONES.find((pC) => pC.Key === 'C01');
	let tmpBefore = await lakeRows(tmpClone.Target);
	let tmpIdsBefore = new Map([ ...tmpBefore ].map(([ pGUID, pRow ]) => [ pGUID, pRow['ID' + tmpClone.Target] ]));

	// L01: re-run with no source change.
	let tmpStampBefore = [ ...tmpBefore.values() ][0][STAMP_COLUMN];
	let tmpConfig = { Entity: tmpClone.Target, GUIDKey: { Columns: TABLES.SHELF_COPY.Key, Prefix: GUID_PREFIX }, RunStamp: { Column: STAMP_COLUMN }, SortField: TABLES.SHELF_COPY.Key.join(','), BatchSize: 500 };
	let tmpOp = operationFor('guidkey-c01', 'C01 ' + tmpClone.Name, BEACON_PLANNED, 'SHELF_COPY', tmpClone.Target, tmpConfig);
	let tmpRun = await saveAndRun(tmpOp);
	let tmpAfter = await lakeRows(tmpClone.Target);
	let tmpProblems = [];
	if (!tmpRun.Ok)
	{
		tmpProblems.push('re-run did not complete cleanly: ' + tmpRun.ErrorText.slice(0, 200));
	}
	if (tmpAfter.size !== tmpBefore.size)
	{
		tmpProblems.push('row count moved ' + tmpBefore.size + ' → ' + tmpAfter.size);
	}
	let tmpMovedIds = [ ...tmpIdsBefore ].filter(([ pGUID, pID ]) => !tmpAfter.has(pGUID) || tmpAfter.get(pGUID)['ID' + tmpClone.Target] !== pID);
	if (tmpMovedIds.length > 0)
	{
		tmpProblems.push(tmpMovedIds.length + ' row(s) changed ID or vanished');
	}
	tmpProblems = tmpProblems.concat(await compareStamps(tmpClone.Target, tmpRun.Outputs.RunStamp));
	if (tmpRun.Outputs.RunStamp === tmpStampBefore)
	{
		tmpProblems.push('the re-run reused the first run\'s stamp [' + tmpStampBefore + ']');
	}
	record('L01', 're-running the clone adds nothing, keeps every ID and re-stamps every row', tmpProblems.length === 0, tmpProblems.join('; ') || (tmpAfter.size + ' rows, IDs unchanged, all restamped'));

	// L02: edit one row and add one in Oracle, then re-run.
	let tmpOra = await libOracle.getConnection(ORACLE);
	try
	{
		await tmpOra.execute(`UPDATE SHELF_COPY SET TITLE = 'Dune (revised)' WHERE ISBN = '0-441-17271-7' AND LOCATION = 'Aisle 3' AND EDITION = 1`);
		await tmpOra.execute(`INSERT INTO SHELF_COPY (ISBN, LOCATION, EDITION, TITLE, PRICE) VALUES ('978-5', 'Aisle 3', 1, 'Added between runs', 5)`);
		await tmpOra.commit();
	}
	finally
	{
		await tmpOra.close();
	}
	tmpRun = await saveAndRun(tmpOp);
	let tmpFinal = await lakeRows(tmpClone.Target);
	tmpProblems = [];
	if (!tmpRun.Ok)
	{
		tmpProblems.push('run after the source change did not complete cleanly: ' + tmpRun.ErrorText.slice(0, 200));
	}
	if (tmpRun.Outputs.Pulled !== 12)
	{
		tmpProblems.push('pulled ' + tmpRun.Outputs.Pulled + ', expected 12');
	}
	tmpProblems = tmpProblems.concat(await compareLanded(tmpClone.Target, [ 'initial', 'added' ]));
	tmpProblems = tmpProblems.concat(await compareStamps(tmpClone.Target, tmpRun.Outputs.RunStamp));
	let tmpEdited = EXPECTED.find((pE) => pE.Target === tmpClone.Target && pE.Tuple === '0-441-17271-7|Aisle 3|1').GUID;
	let tmpEditedRow = tmpFinal.get(tmpEdited);
	if (!tmpEditedRow || tmpEditedRow.TITLE !== 'Dune (revised)')
	{
		tmpProblems.push('the edited title did not arrive: ' + (tmpEditedRow ? JSON.stringify(tmpEditedRow.TITLE) : 'row missing'));
	}
	else if (tmpEditedRow['ID' + tmpClone.Target] !== tmpIdsBefore.get(tmpEdited))
	{
		tmpProblems.push('the edited row changed ID (insert instead of update)');
	}
	let tmpStillSame = [ ...tmpIdsBefore ].filter(([ pGUID, pID ]) => tmpFinal.has(pGUID) && tmpFinal.get(pGUID)['ID' + tmpClone.Target] === pID).length;
	if (tmpStillSame !== tmpIdsBefore.size)
	{
		tmpProblems.push((tmpIdsBefore.size - tmpStillSame) + ' prior row(s) changed ID');
	}
	record('L02', 'a source edit updates its row in place; a source insert adds exactly one row', tmpProblems.length === 0, tmpProblems.join('; ') || (tmpFinal.size + ' rows, edit applied in place, 1 added'));
}

/**
 * Compare GUID sets landed by different beacons for the same source table.
 */
async function runDriftChecks()
{
	let fShared = async (pA, pB) =>
	{
		let tmpA = new Set((await lakeRows(pA)).keys());
		let tmpB = new Set((await lakeRows(pB)).keys());
		return [ ...tmpA ].filter((pG) => tmpB.has(pG)).length;
	};
	let tmpChecks =
	[
		{ Key: 'D01', Name: 'SHELF_COPY: NumberAsString and TZ leave a CHAR/VARCHAR2/integer key alone', A: 'Mirror_SHELF_COPY_NUM', B: 'Mirror_SHELF_COPY_CHI', Shared: 11 },
		{ Key: 'D02', Name: 'BOOK_EVENT: NumberAsString leaves a DATE key alone', A: 'Mirror_BOOK_EVENT', B: 'Mirror_BOOK_EVENT_NUM', Shared: 5 },
		{ Key: 'D03', Name: 'BOOK_EVENT: TZ=America/Chicago shares no GUID with TZ=UTC', A: 'Mirror_BOOK_EVENT', B: 'Mirror_BOOK_EVENT_CHI', Shared: 0 },
		{ Key: 'D04', Name: 'BOOK_SCAN: TZ=America/Chicago shares no GUID with TZ=UTC', A: 'Mirror_BOOK_SCAN', B: 'Mirror_BOOK_SCAN_CHI', Shared: 0 },
		{ Key: 'D05', Name: 'LEDGER_LINE: NumberAsString moves the two keys below one and keeps the other two', A: 'Mirror_LEDGER_LINE', B: 'Mirror_LEDGER_LINE_NUM', Shared: 2 }
	];
	for (let tmpCheck of tmpChecks)
	{
		if (!selected(tmpCheck.Key))
		{
			continue;
		}
		let tmpShared = await fShared(tmpCheck.A, tmpCheck.B);
		record(tmpCheck.Key, tmpCheck.Name, tmpShared === tmpCheck.Shared, tmpShared + ' GUID(s) shared between ' + tmpCheck.A + ' and ' + tmpCheck.B + (tmpShared === tmpCheck.Shared ? '' : ', expected ' + tmpCheck.Shared));
	}
}

(async function main()
{
	console.log('=== guidkey-clone-validation ===  mapper=' + MAPPER_BASE);

	let tmpPlannedId = await waitForConnection(BEACON_PLANNED, SOURCE_CONN);
	let tmpNumericId = await waitForConnection(BEACON_NUMERIC, SOURCE_CONN);
	let tmpChicagoId = await waitForConnection(BEACON_CHICAGO, SOURCE_CONN);
	let tmpLakeId = await waitForConnection(BEACON_LAKE, LAKE_CONN);
	console.log('  connections ready');

	let tmpSourceTables = Object.keys(TABLES);
	await enableTables(BEACON_PLANNED, tmpPlannedId, tmpSourceTables);
	await enableTables(BEACON_NUMERIC, tmpNumericId, tmpSourceTables);
	await enableTables(BEACON_CHICAGO, tmpChicagoId, tmpSourceTables);
	console.log('  source endpoints enabled on all three source beacons');

	let tmpLakeTables = CLONES.map((pC) => lakeTableFor(pC.Target, pC.Source));
	let tmpEnsure = await request('POST', '/mapper/admin/ensure-schema',
		{ BeaconName: BEACON_LAKE, IDBeaconConnection: tmpLakeId, SchemaName: 'guidkey-clone-validation', SchemaJSON: { SchemaName: 'guidkey-clone-validation', Version: 1, Tables: tmpLakeTables } }, 120000);
	if (tmpEnsure.status >= 300 || !tmpEnsure.body || !tmpEnsure.body.Success)
	{
		throw new Error('ensure-schema failed: HTTP ' + tmpEnsure.status + ' ' + JSON.stringify(tmpEnsure.body).slice(0, 400));
	}
	console.log('  lake tables created: ' + ((tmpEnsure.body.Result && tmpEnsure.body.Result.TablesCreated) || []).length + ', endpoints enabled: ' + (tmpEnsure.body.Enabled || []).filter((pE) => pE.Success).length);

	_Lake = new libPg.Client(LAKE);
	await _Lake.connect();

	console.log('---- save-time validation ----');
	for (let tmpCase of SAVE_REJECTS)
	{
		if (selected(tmpCase.Key))
		{
			await runSaveReject(tmpCase);
		}
	}

	console.log('---- clones ----');
	for (let tmpClone of CLONES)
	{
		if (!selected(tmpClone.Key))
		{
			continue;
		}
		try
		{
			await runClone(tmpClone);
		}
		catch (pErr)
		{
			record(tmpClone.Key, tmpClone.Name, false, 'threw: ' + pErr.message);
		}
	}

	if (selected('L01') || selected('L02'))
	{
		console.log('---- re-runs and source changes ----');
		try
		{
			await runLifecycle();
		}
		catch (pErr)
		{
			record('L01', 'lifecycle', false, 'threw: ' + pErr.message);
		}
	}

	console.log('---- which beacon settings move a GUID ----');
	await runDriftChecks();

	await _Lake.end();

	let tmpFailures = RESULTS.filter((pR) => !pR.Ok);
	console.log('---- summary ----');
	console.log('  ' + (RESULTS.length - tmpFailures.length) + '/' + RESULTS.length + ' checks passed');
	if (tmpFailures.length === 0)
	{
		console.log('PASS');
		process.exit(0);
	}
	console.log('FAIL — ' + tmpFailures.map((pF) => pF.Key).join(', '));
	process.exit(1);
})().catch((pErr) =>
{
	console.error('FAIL — runner crashed: ' + pErr.message);
	process.exit(2);
});
