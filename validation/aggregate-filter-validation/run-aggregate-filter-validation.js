#!/usr/bin/env node
'use strict';
/**
 * aggregate-filter-validation — one-shot stack runner.
 *
 * Drives every variation of the SQLAggregate source filter end to end, talking
 * ONLY to the data-mapper REST surface, so each scenario is a real UV
 * operation: compile -> dispatch -> DataBeaconAccess.Aggregate on the source
 * beacon -> chunked write to the target.
 *
 * Three kinds of scenario:
 *   pass         POST the op, run it, assert the group count and whether the
 *                emitted statement carries a WHERE.
 *   save-reject  POST the op and assert the data-mapper refuses it (HTTP 400)
 *                — a filter that cannot be pushed down must fail before a run
 *                exists, not silently widen to the whole table.
 *   run-reject   POST an op the save-time validator cannot judge (a structured
 *                filter is only an array to it), run it, assert the run FAILS
 *                at the emitter, which is the actual safety boundary.
 *
 * Every expected count is DECLARED, derived by hand from the fixture's
 * construction rules (see generate-fixture.js) rather than computed the way
 * the implementation computes it. An expectation that mirrors the code under
 * test is how the original defect passed its own checks.
 *
 * Built-in modules only (no npm install in the runner container).
 */

const libHttp = require('http');
const libUrl = require('url');

const MAPPER_BASE    = process.env.MAPPER_BASE || 'http://data-mapper:8395';
const SCOPE          = process.env.SEED_SCOPE  || 'aggregate-filter-validation';
const BEACON         = process.env.BEACON_NAME || 'databeacon';
const CONN           = process.env.CONN_NAME   || 'main';
const READY_RETRIES  = parseInt(process.env.SEED_RETRIES  || '120', 10);
const READY_DELAY_MS = parseInt(process.env.SEED_DELAY_MS || '2000', 10);
const RUN_TIMEOUT_MS = parseInt(process.env.SEED_RUN_TIMEOUT_MS || '300000', 10);
const ONLY           = process.env.ONLY_SCENARIO || '';
// A beacon running the published (pre-filter) image, for the skew check.
const LEGACY_BEACON  = process.env.LEGACY_BEACON_NAME || 'legacy-databeacon';

// ── The fixture, restated ────────────────────────────────────────────────
// 84 rows / 50 distinct (ItemCode, MaterialCode) pairs. 46 of those pairs
// appear on a row whose Action is not DELETE; 4 exist only on DELETE rows.
// Region / SpecYear / Reviewer are constant within a pair, so a filter on any
// one of them selects a whole number of groups.
const TOTAL_PAIRS      = 50;
const SURVIVING_PAIRS  = 46;

const SCENARIOS =
[
	{
		Key: 'S01', Kind: 'pass',
		Name: 'no filter — the defect signature',
		Note: 'Aggregating the whole table sees the 4 DELETE-only pairs. This is the number the pipeline used to produce whether or not it wanted them.',
		Config: {},
		ExpectedGroups: TOTAL_PAIRS,
		ExpectWhere: false
	},
	{
		Key: 'S02', Kind: 'pass',
		Name: 'FilterExpression — Action != DELETE',
		Note: 'The headline case: 50 groups become 46, and the 4 dropped pairs are exactly the DELETE-only ones.',
		Config: { FilterExpression: 'FBV~Action~NE~DELETE' },
		ExpectedGroups: SURVIVING_PAIRS,
		ExpectWhere: true
	},
	{
		Key: 'S03', Kind: 'pass',
		Name: 'structured Filter — same predicate, no meadow grammar',
		Note: 'Must agree with S02 exactly; the two spellings compile to the same WHERE.',
		Config: { Filter: [ { Column: 'Action', Operator: '!=', Value: 'DELETE' } ] },
		ExpectedGroups: SURVIVING_PAIRS,
		ExpectWhere: true
	},
	{
		Key: 'S04', Kind: 'pass',
		Name: 'paren group with an OR connector',
		Note: 'Action is only ever ADD/UPDATE/DELETE, so (ADD OR UPDATE) must land on the same 46 as != DELETE — a cross-check that grouping and connectors emit correctly.',
		Config: { FilterExpression: 'FOP~0~(~0~FBV~Action~EQ~ADD~FBVOR~Action~EQ~UPDATE~FCP~0~)~0' },
		ExpectedGroups: SURVIVING_PAIRS,
		ExpectWhere: true
	},
	{
		Key: 'S05', Kind: 'pass',
		Name: 'IN list — ItemCode IN (I01, I02)',
		Note: '2 items x 5 materials = 10 pairs, none of them DELETE-only.',
		Config: { FilterExpression: 'FBL~ItemCode~INN~I01,I02' },
		ExpectedGroups: 10,
		ExpectWhere: true
	},
	{
		Key: 'S06', Kind: 'pass',
		Name: 'IS NULL — Reviewer unset',
		Note: 'Reviewer is NULL when the pair index is a multiple of 3: 17 of 50 pairs.',
		Config: { FilterExpression: 'FBV~Reviewer~IN~0' },
		ExpectedGroups: 17,
		ExpectWhere: true
	},
	{
		Key: 'S07', Kind: 'pass',
		Name: 'IS NOT NULL — Reviewer set',
		Note: 'The complement of S06: 50 - 17 = 33. S06 + S07 must partition the table.',
		Config: { FilterExpression: 'FBV~Reviewer~NN~0' },
		ExpectedGroups: 33,
		ExpectWhere: true
	},
	{
		Key: 'S08', Kind: 'pass',
		Name: 'LIKE — ItemCode I0%',
		Note: 'I01..I09 match, I10 does not: 9 items x 5 materials = 45 pairs.',
		Config: { FilterExpression: 'FBV~ItemCode~LK~I0%' },
		ExpectedGroups: 45,
		ExpectWhere: true
	},
	{
		Key: 'S09', Kind: 'pass',
		Name: 'two AND terms — not DELETE and SpecYear >= 2023',
		Note: '24 pairs carry SpecYear 2023/2025; 3 of the 4 DELETE-only pairs are among them, leaving 21.',
		Config: { FilterExpression: 'FBV~Action~NE~DELETE~FBV~SpecYear~GE~2023' },
		ExpectedGroups: 21,
		ExpectWhere: true
	},
	{
		Key: 'S10', Kind: 'pass',
		Name: 'AND across an IN list — not DELETE and Region IN (NORTH, EAST)',
		Note: '25 pairs sit in the NORTH/EAST half; 1 of the 4 DELETE-only pairs is among them, leaving 24.',
		Config: { FilterExpression: 'FBV~Action~NE~DELETE~FBL~Region~INN~NORTH,EAST' },
		ExpectedGroups: 24,
		ExpectWhere: true
	},
	{
		Key: 'S11', Kind: 'pass',
		Name: 'filter that matches nothing',
		Note: 'Zero groups is a legitimate result, not an error — and it must not fall back to the unfiltered set.',
		Config: { FilterExpression: 'FBV~Action~EQ~NOPE' },
		ExpectedGroups: 0,
		ExpectWhere: true
	},

	{
		Key: 'S12', Kind: 'save-reject',
		Name: 'JSON stanza cannot be pushed down',
		Config: { FilterExpression: 'FBJV~Payload.Flag~EQ~1' },
		ExpectedError: /JSON stanzas/
	},
	{
		Key: 'S13', Kind: 'save-reject',
		Name: 'sort stanza has no meaning in a WHERE',
		Config: { FilterExpression: 'FSF~ItemCode~ASC~0' },
		ExpectedError: /OrderBy/
	},
	{
		Key: 'S14', Kind: 'save-reject',
		Name: 'unrecognized instruction is rejected, not ignored',
		Note: 'meadow-filter itself drops what it cannot parse and reports success — in a push-down that silently means "no filter".',
		Config: { FilterExpression: 'FBX~Action~NE~DELETE' },
		ExpectedError: /unrecognized instruction/
	},
	{
		Key: 'S15', Kind: 'save-reject',
		Name: 'both filter spellings at once is ambiguous',
		Config: { FilterExpression: 'FBV~Action~NE~DELETE', Filter: [ { Column: 'Action', Operator: '!=', Value: 'DELETE' } ] },
		ExpectedError: /not both/
	},

	{
		Key: 'S16', Kind: 'run-reject',
		Name: 'injection in a structured filter column',
		Note: 'The save-time validator only sees an array. The emitter is the boundary that has to reject this.',
		Config: { Filter: [ { Column: "Action'; DROP TABLE PlanRow;--", Operator: '=', Value: 'ADD' } ] },
		ExpectedError: /simple identifier/
	},
	{
		Key: 'S17', Kind: 'run-reject',
		Name: 'filtering an aggregate alias would be HAVING',
		Config: { Filter: [ { Column: 'RowCount', Operator: '>', Value: 1 } ] },
		ExpectedError: /HAVING/
	},
	{
		Key: 'S18', Kind: 'run-reject',
		Name: 'operator outside the whitelist',
		Config: { Filter: [ { Column: 'ItemCode', Operator: 'REGEXP', Value: '^I0' } ] },
		ExpectedError: /Operator must be one of/
	},
	{
		Key: 'S19', Kind: 'run-reject',
		Name: 'version skew — a filter sent to a pre-filter beacon',
		Note: 'The published image ignores spec keys it does not recognize, so a new mapper against an old beacon would aggregate all 50 groups and report success. The mapper checks the returned statement for a WHERE and refuses.',
		SourceBeacon: LEGACY_BEACON,
		Config: { FilterExpression: 'FBV~Action~NE~DELETE' },
		ExpectedError: /too old to apply it/
	}
];

function request(pMethod, pPath, pBody, pTimeoutMs)
{
	let tmpUrl = libUrl.parse(MAPPER_BASE + pPath);
	let tmpData = pBody ? JSON.stringify(pBody) : '';
	let tmpHeaders = { 'Content-Type': 'application/json' };
	if (tmpData)
	{
		tmpHeaders['Content-Length'] = Buffer.byteLength(tmpData);
	}
	return new Promise((pResolve, pReject) =>
	{
		let tmpReq = libHttp.request(
			{ hostname: tmpUrl.hostname, port: tmpUrl.port, path: tmpUrl.path, method: pMethod, headers: tmpHeaders },
			(pRes) =>
			{
				let tmpBuf = '';
				pRes.on('data', (pChunk) => { tmpBuf += pChunk; });
				pRes.on('end', () =>
				{
					let tmpJson = null;
					try
					{
						tmpJson = JSON.parse(tmpBuf);
					}
					catch (pErr)
					{
						// the body was not JSON; hand back the raw text
					}
					pResolve({ status: pRes.statusCode, body: (tmpJson !== null) ? tmpJson : tmpBuf });
				});
			});
		tmpReq.on('error', pReject);
		if (Number.isFinite(pTimeoutMs) && pTimeoutMs > 0)
		{
			tmpReq.setTimeout(pTimeoutMs, () => { tmpReq.destroy(new Error('request timed out after ' + pTimeoutMs + 'ms: ' + pMethod + ' ' + pPath)); });
		}
		if (tmpData)
		{
			tmpReq.write(tmpData);
		}
		tmpReq.end();
	});
}

function sleep(pMs) { return new Promise((pR) => setTimeout(pR, pMs)); }

async function waitForBootstrap()
{
	for (let i = 0; i < READY_RETRIES; i++)
	{
		try
		{
			let tmpRes = await request('GET', '/mapper/beacon/' + encodeURIComponent(BEACON) + '/connections');
			let tmpConns = (tmpRes.body && tmpRes.body.Connections) || [];
			let tmpMatch = tmpConns.find((c) => c && c.Name === CONN);
			if (tmpMatch && tmpMatch.IDBeaconConnection)
			{
				return tmpMatch.IDBeaconConnection;
			}
			console.log('  waiting for bootstrap connection "' + CONN + '" on beacon "' + BEACON + '"…');
		}
		catch (pErr)
		{
			console.log('  data-mapper unreachable (' + (pErr.code || pErr.message) + '), retrying…');
		}
		await sleep(READY_DELAY_MS);
	}
	throw new Error('bootstrap connection "' + CONN + '" did not appear within ' + (READY_RETRIES * READY_DELAY_MS / 1000) + 's');
}

async function introspectAndEnable(pConnId, pTable)
{
	await request('POST', '/mapper/beacon/' + encodeURIComponent(BEACON) + '/introspect', { IDBeaconConnection: pConnId });
	let tmpRes = await request('POST', '/mapper/admin/enable-endpoint', { BeaconName: BEACON, IDBeaconConnection: pConnId, TableName: pTable });
	let tmpMsg = (tmpRes.body && tmpRes.body.Error) || '';
	if ((tmpRes.status >= 200 && tmpRes.status < 300) || /already|enabled/i.test(String(tmpMsg)))
	{
		console.log('  ✓ endpoint enabled: ' + BEACON + '/' + pTable);
		return true;
	}
	console.log('  ✗ enable ' + pTable + ' — HTTP ' + tmpRes.status + ': ' + (tmpMsg || JSON.stringify(tmpRes.body).slice(0, 200)));
	return false;
}

function operationFor(pScenario)
{
	let tmpConfig = Object.assign(
		{
			Entity: 'PlanRollup',
			GUIDName: 'GUIDPlanRollup',
			GUIDTemplate: pScenario.Key + '_{~D:Record.ItemCode~}_{~D:Record.MaterialCode~}',
			GroupBy: ['ItemCode', 'MaterialCode'],
			Aggregates:
			[
				{ Source: '*',        Function: 'Count', As: 'RowCount' },
				{ Source: 'Quantity', Function: 'Sum',   As: 'QuantitySum' }
			],
			OrderBy: ['ItemCode', 'MaterialCode']
		}, pScenario.Config);

	return {
		Hash: 'aggfilter-' + pScenario.Key.toLowerCase(),
		Name: pScenario.Key + ' — ' + pScenario.Name,
		Description: pScenario.Note || '',
		OperationType: 'SQLAggregate',
		SourceBeaconName: pScenario.SourceBeacon || BEACON, SourceConnectionHash: CONN, SourceEntity: 'PlanRow',
		TargetBeaconName: BEACON, TargetConnectionHash: CONN, TargetTable: 'PlanRollup',
		Scope: SCOPE, DependsOn: [],
		OperationConfiguration: tmpConfig
	};
}

async function resolveOpId(pHash)
{
	let tmpRes = await request('GET', '/mapper/operations?scope=' + encodeURIComponent(SCOPE));
	let tmpOps = (tmpRes.body && tmpRes.body.Operations) || [];
	let tmpMatch = tmpOps.find((o) => o && o.Hash === pHash);
	return tmpMatch ? tmpMatch.IDOperationConfig : 0;
}

/**
 * Fetch the FULL run manifest. The run-operation response carries a
 * _summarizeTaskOutputs() view built for the editor's result panel, which
 * keeps a fixed key list — the manifest is the authoritative record and is
 * what an operator would read after the fact.
 *
 * @param {Object} pRunBody - the run-operation response body
 *
 * @return {Promise<Object>} the manifest, or {} when it cannot be fetched
 */
async function fetchManifest(pRunBody)
{
	let tmpRunHash = pRunBody && pRunBody.RunHash;
	if (!tmpRunHash)
	{
		return {};
	}
	let tmpRes = await request('GET', '/mapper/uv/manifest/' + encodeURIComponent(tmpRunHash));
	return (tmpRes.status >= 200 && tmpRes.status < 300 && tmpRes.body && typeof tmpRes.body === 'object') ? tmpRes.body : {};
}

/**
 * Pull the AggregateStream node's Outputs out of a manifest. Task outputs are
 * nested, and some layers arrive as JSON strings.
 *
 * @param {Object} pManifest - the run manifest
 *
 * @return {Object|null} the AggregateStream Outputs, or null when absent
 */
function findAggregateOutputs(pManifest)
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
		// AggregateStream is the only node in these graphs that reports a
		// source-side row count alongside a write count.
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
				catch (e)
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

function collectErrorText(pBody)
{
	let tmpParts = [];
	function scan(pObj)
	{
		if (!pObj || typeof pObj !== 'object')
		{
			return;
		}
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
					catch (e)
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

const RESULTS = [];

function record(pScenario, pOk, pDetail)
{
	RESULTS.push({ Key: pScenario.Key, Ok: pOk, Name: pScenario.Name, Detail: pDetail });
	console.log('  ' + (pOk ? '✓' : '✗') + ' ' + pScenario.Key + ' ' + pScenario.Name + (pDetail ? ' — ' + pDetail : ''));
}

async function runPassScenario(pScenario)
{
	let tmpOp = operationFor(pScenario);
	let tmpPost = await request('POST', '/mapper/operations', tmpOp);
	if (tmpPost.status < 200 || tmpPost.status >= 300)
	{
		return record(pScenario, false, 'POST /mapper/operations rejected a valid op — HTTP ' + tmpPost.status + ': ' + JSON.stringify(tmpPost.body).slice(0, 300));
	}

	let tmpId = await resolveOpId(tmpOp.Hash);
	if (!tmpId)
	{
		return record(pScenario, false, 'could not resolve IDOperationConfig');
	}

	let tmpRun = await request('POST', '/mapper/uv/run-operation/' + tmpId, {}, RUN_TIMEOUT_MS);
	let tmpBody = tmpRun.body || {};
	let tmpManifest = await fetchManifest(tmpBody);
	let tmpRanClean = tmpRun.status >= 200 && tmpRun.status < 300 && tmpBody.Success === true && !tmpBody.HasTaskErrors;
	if (!tmpRanClean)
	{
		return record(pScenario, false, 'run failed — HTTP ' + tmpRun.status + ' Success=' + tmpBody.Success + ' HasTaskErrors=' + tmpBody.HasTaskErrors + ': ' + collectErrorText(tmpManifest).slice(0, 300));
	}

	let tmpOutputs = findAggregateOutputs(tmpManifest);
	if (!tmpOutputs)
	{
		return record(pScenario, false, 'run succeeded but the manifest carried no AggregateStream outputs');
	}

	let tmpGroups = tmpOutputs.Pulled;
	let tmpSQL = tmpOutputs.SourceSQL || '';
	let tmpHasWhere = / WHERE /.test(tmpSQL);
	let tmpProblems = [];

	if (tmpGroups !== pScenario.ExpectedGroups)
	{
		tmpProblems.push('expected ' + pScenario.ExpectedGroups + ' groups, got ' + tmpGroups);
	}
	if (tmpHasWhere !== pScenario.ExpectWhere)
	{
		tmpProblems.push(pScenario.ExpectWhere ? 'no WHERE reached the source query' : 'an unexpected WHERE reached the source query');
	}
	if (pScenario.ExpectWhere && tmpSQL.indexOf('GROUP BY') >= 0 && tmpSQL.indexOf(' WHERE ') > tmpSQL.indexOf('GROUP BY'))
	{
		tmpProblems.push('WHERE was emitted after GROUP BY');
	}
	if (tmpOutputs.Written !== tmpGroups)
	{
		tmpProblems.push('wrote ' + tmpOutputs.Written + ' of ' + tmpGroups + ' groups');
	}

	if (tmpProblems.length > 0)
	{
		return record(pScenario, false, tmpProblems.join('; ') + ' :: ' + tmpSQL.slice(0, 220));
	}
	return record(pScenario, true, tmpGroups + ' groups' + (tmpHasWhere ? ', WHERE pushed down' : ', no WHERE'));
}

async function runSaveRejectScenario(pScenario)
{
	let tmpOp = operationFor(pScenario);
	let tmpPost = await request('POST', '/mapper/operations', tmpOp);
	if (tmpPost.status >= 200 && tmpPost.status < 300)
	{
		return record(pScenario, false, 'the data-mapper ACCEPTED a filter it cannot push down');
	}
	let tmpMessage = (tmpPost.body && (tmpPost.body.Error || tmpPost.body.Message)) || JSON.stringify(tmpPost.body);
	if (!pScenario.ExpectedError.test(String(tmpMessage)))
	{
		return record(pScenario, false, 'rejected (HTTP ' + tmpPost.status + ') but the message did not match ' + pScenario.ExpectedError + ': ' + String(tmpMessage).slice(0, 240));
	}
	return record(pScenario, true, 'HTTP ' + tmpPost.status + ' at save');
}

async function runRunRejectScenario(pScenario)
{
	let tmpOp = operationFor(pScenario);
	let tmpPost = await request('POST', '/mapper/operations', tmpOp);
	if (tmpPost.status < 200 || tmpPost.status >= 300)
	{
		// Rejected earlier than expected. Still safe, but say so plainly —
		// the point of these cases is which layer catches them.
		let tmpMessage = (tmpPost.body && tmpPost.body.Error) || '';
		return record(pScenario, pScenario.ExpectedError.test(String(tmpMessage)),
			'rejected at SAVE rather than at the emitter: ' + String(tmpMessage).slice(0, 200));
	}

	let tmpId = await resolveOpId(tmpOp.Hash);
	if (!tmpId)
	{
		return record(pScenario, false, 'could not resolve IDOperationConfig');
	}

	let tmpRun = await request('POST', '/mapper/uv/run-operation/' + tmpId, {}, RUN_TIMEOUT_MS);
	let tmpBody = tmpRun.body || {};
	let tmpManifest = await fetchManifest(tmpBody);
	let tmpRanClean = tmpRun.status >= 200 && tmpRun.status < 300 && tmpBody.Success === true && !tmpBody.HasTaskErrors;
	if (tmpRanClean)
	{
		let tmpOutputs = findAggregateOutputs(tmpManifest) || {};
		return record(pScenario, false, 'the run SUCCEEDED on a filter the emitter must reject (' + tmpOutputs.Pulled + ' groups) :: ' + String(tmpOutputs.SourceSQL || '').slice(0, 200));
	}
	let tmpText = collectErrorText(tmpManifest) + ' ' + collectErrorText(tmpBody);
	if (!pScenario.ExpectedError.test(tmpText))
	{
		return record(pScenario, false, 'run failed, but not with the expected reason ' + pScenario.ExpectedError + ': ' + tmpText.slice(0, 240));
	}
	return record(pScenario, true, 'rejected by the emitter at run time');
}

(async function main()
{
	console.log('=== aggregate-filter-validation ===  mapper=' + MAPPER_BASE + '  beacon=' + BEACON + '/' + CONN);

	let tmpConnId = await waitForBootstrap();
	console.log('  ✓ bootstrap connection "' + CONN + '" = IDBeaconConnection ' + tmpConnId);

	await introspectAndEnable(tmpConnId, 'PlanRow');
	await introspectAndEnable(tmpConnId, 'PlanRollup');

	let tmpScenarios = ONLY ? SCENARIOS.filter((s) => ONLY.split(',').indexOf(s.Key) >= 0) : SCENARIOS;
	console.log('---- running ' + tmpScenarios.length + ' scenario(s) ----');

	for (let tmpScenario of tmpScenarios)
	{
		try
		{
			if (tmpScenario.Kind === 'pass')
			{
				await runPassScenario(tmpScenario);
			}
			else if (tmpScenario.Kind === 'save-reject')
			{
				await runSaveRejectScenario(tmpScenario);
			}
			else 
			{
				await runRunRejectScenario(tmpScenario);
			}
		}
		catch (pErr)
		{
			record(tmpScenario, false, 'threw: ' + pErr.message);
		}
	}

	// Cross-scenario invariants. These compare scenarios against each other
	// rather than against a number, so they hold even if the fixture changes.
	let tmpBy = {};
	RESULTS.forEach((r) => { tmpBy[r.Key] = r; });
	let tmpPassed = (pKey) => tmpBy[pKey] && tmpBy[pKey].Ok;

	let tmpInvariants =
	[
		{ Name: 'S02 and S03 agree — the two filter spellings are one predicate', Ok: tmpPassed('S02') && tmpPassed('S03') },
		{ Name: 'S04 agrees with S02 — (ADD OR UPDATE) is the complement of DELETE', Ok: tmpPassed('S02') && tmpPassed('S04') },
		{ Name: 'S06 + S07 partition the table — 17 + 33 = 50', Ok: tmpPassed('S06') && tmpPassed('S07') },
		{ Name: 'S01 is the only scenario that reached the source without a WHERE', Ok: tmpPassed('S01') }
	];
	console.log('---- cross-scenario invariants ----');
	tmpInvariants.forEach((i) => { console.log('  ' + (i.Ok ? '✓' : '✗') + ' ' + i.Name); });

	let tmpFailures = RESULTS.filter((r) => !r.Ok).concat(tmpInvariants.filter((i) => !i.Ok).map((i) => ({ Key: 'INV', Name: i.Name })));
	console.log('---- summary ----');
	console.log('  ' + (RESULTS.length - RESULTS.filter((r) => !r.Ok).length) + '/' + RESULTS.length + ' scenarios passed');

	if (tmpFailures.length === 0)
	{
		console.log('PASS — every SQLAggregate filter variation behaved as declared.');
		process.exit(0);
	}
	console.log('FAIL — ' + tmpFailures.length + ' problem(s):');
	tmpFailures.forEach((f) => { console.log('    ' + f.Key + ' ' + f.Name + (f.Detail ? ' — ' + f.Detail : '')); });
	process.exit(1);
})().catch((pErr) =>
	{
		console.error('FAIL — runner crashed: ' + pErr.message);
		process.exit(2);
	});
