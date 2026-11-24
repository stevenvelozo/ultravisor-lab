#!/usr/bin/env node
'use strict';
/**
 * Unnest validation — one-shot stack seeder.
 *
 * Runs after the data-mapper + databeacon are up. The source Document rows and
 * the empty MoistureReading target are pre-loaded by the MySQL init SQL. This
 * seeder, talking ONLY to the data-mapper REST surface (so every beacon
 * interaction happens as a UV operation, never a direct dispatch):
 *
 *   1. Waits for the data-mapper bootstrap to provision the 'main' connection.
 *   2. Introspects + enables read/write endpoints for Document + MoistureReading.
 *   3. POSTs an OperationType=Unnest OperationConfig (compiled by our
 *      _compileUnnestToOperation into a Pull -> UnnestRecords -> Comprehend ->
 *      Write graph).
 *   4. Runs it via /mapper/uv/run-operation/<id> (UV-only), and asserts the run
 *      succeeded and the exploded element-row count matches EXPECTED_ROWS.
 *
 * Built-in modules only (no npm install in the init container).
 */

const libHttp = require('http');
const libUrl = require('url');

const MAPPER_BASE    = process.env.MAPPER_BASE || 'http://data-mapper:8395';
const SCOPE          = process.env.SEED_SCOPE  || 'unnest-validation';
const BEACON         = process.env.BEACON_NAME || 'databeacon';
const CONN           = process.env.CONN_NAME   || 'main';
const EXPECTED_ROWS  = parseInt(process.env.EXPECTED_ROWS || '3', 10);
const READY_RETRIES  = parseInt(process.env.SEED_RETRIES  || '120', 10);
const READY_DELAY_MS = parseInt(process.env.SEED_DELAY_MS || '2000', 10);
const RUN_TIMEOUT_MS = parseInt(process.env.SEED_RUN_TIMEOUT_MS || '300000', 10);

function request(pMethod, pPath, pBody, pTimeoutMs)
{
	let tmpUrl = libUrl.parse(MAPPER_BASE + pPath);
	let tmpData = pBody ? JSON.stringify(pBody) : '';
	let tmpHeaders = { 'Content-Type': 'application/json' };
	if (tmpData) { tmpHeaders['Content-Length'] = Buffer.byteLength(tmpData); }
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
					try { tmpJson = JSON.parse(tmpBuf); } catch (pErr) { /* not json */ }
					pResolve({ status: pRes.statusCode, body: (tmpJson !== null) ? tmpJson : tmpBuf });
				});
			});
		tmpReq.on('error', pReject);
		if (Number.isFinite(pTimeoutMs) && pTimeoutMs > 0)
		{
			tmpReq.setTimeout(pTimeoutMs, () => { tmpReq.destroy(new Error('request timed out after ' + pTimeoutMs + 'ms: ' + pMethod + ' ' + pPath)); });
		}
		if (tmpData) { tmpReq.write(tmpData); }
		tmpReq.end();
	});
}

function sleep(pMs) { return new Promise((pR) => setTimeout(pR, pMs)); }

async function listConnections()
{
	let tmpRes = await request('GET', '/mapper/beacon/' + encodeURIComponent(BEACON) + '/connections');
	if (tmpRes.status !== 200) { return null; }
	return (tmpRes.body && tmpRes.body.Connections) || [];
}

async function waitForBootstrap()
{
	for (let i = 0; i < READY_RETRIES; i++)
	{
		try
		{
			let tmpConns = await listConnections();
			let tmpMatch = (tmpConns || []).find((c) => c && c.Name === CONN);
			if (tmpMatch && tmpMatch.IDBeaconConnection) { return tmpMatch.IDBeaconConnection; }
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

const UNNEST_OP =
{
	Hash: 'unnest-validation-moisture',
	Name: 'Explode Document.MoistureTable -> MoistureReading',
	Description: 'Validation: UnnestRecords explodes the MoistureTable array-of-objects into one MoistureReading per element.',
	OperationType: 'Unnest',
	SourceBeaconName: BEACON, SourceConnectionHash: CONN, SourceEntity: 'Document',
	TargetBeaconName: BEACON, TargetConnectionHash: CONN, TargetTable: 'MoistureReading',
	Scope: SCOPE, DependsOn: [],
	OperationConfiguration:
	{
		Entity: 'MoistureReading',
		GUIDName: 'GUIDMoistureReading',
		GUIDTemplate: 'MR_{~D:Record.SampleID~}_{~D:Record.ElementIndex~}',
		ArrayPath: 'MoistureTable',
		ParentCarry: { SampleID: '{~D:Record.SampleID~}', ElementIndex: '{~D:Record.ElementIndex~}' },
		ElementProjection: { Layer: '{~D:Element.Layer~}', MoisturePct: '{~D:Element.MoisturePct~}', Pass: '{~D:Element.Pass~}' }
	}
};

async function resolveOpId()
{
	let tmpRes = await request('GET', '/mapper/operations?scope=' + encodeURIComponent(SCOPE));
	let tmpOps = (tmpRes.body && tmpRes.body.Operations) || [];
	let tmpMatch = tmpOps.find((o) => o && o.Hash === UNNEST_OP.Hash);
	return tmpMatch ? tmpMatch.IDOperationConfig : 0;
}

// Best-effort extraction of the exploded element-row count from the run manifest.
function extractElementCount(pBody)
{
	let tmpFound = null;
	function scan(pObj)
	{
		if (!pObj || typeof pObj !== 'object') { return; }
		if (typeof pObj.ElementCount === 'number') { tmpFound = pObj.ElementCount; }
		else if (tmpFound === null && typeof pObj.RecordCount === 'number' && pObj.Result !== undefined) { tmpFound = pObj.RecordCount; }
		for (let tmpKey of Object.keys(pObj))
		{
			let tmpVal = pObj[tmpKey];
			if (typeof tmpVal === 'string' && /^[\[{]/.test(tmpVal)) { try { scan(JSON.parse(tmpVal)); } catch (e) { /* skip */ } }
			else if (tmpVal && typeof tmpVal === 'object') { scan(tmpVal); }
		}
	}
	scan(pBody.TaskOutputs || pBody);
	return tmpFound;
}

(async function main()
{
	console.log('=== unnest-validation seeder ===  mapper=' + MAPPER_BASE + '  beacon=' + BEACON + '/' + CONN);

	let tmpConnId = await waitForBootstrap();
	console.log('  ✓ bootstrap connection "' + CONN + '" = IDBeaconConnection ' + tmpConnId);

	await introspectAndEnable(tmpConnId, 'Document');
	await introspectAndEnable(tmpConnId, 'MoistureReading');

	let tmpPost = await request('POST', '/mapper/operations', UNNEST_OP);
	console.log('  · POST /mapper/operations -> HTTP ' + tmpPost.status);

	let tmpId = await resolveOpId();
	if (!tmpId) { console.log('FAIL — could not resolve IDOperationConfig for ' + UNNEST_OP.Hash); process.exit(1); }
	console.log('  ✓ operation ' + UNNEST_OP.Hash + ' = IDOperationConfig ' + tmpId);

	console.log('  → running via UV: POST /mapper/uv/run-operation/' + tmpId);
	let tmpRun = await request('POST', '/mapper/uv/run-operation/' + tmpId, {}, RUN_TIMEOUT_MS);
	let tmpBody = tmpRun.body || {};
	let tmpOk = tmpRun.status >= 200 && tmpRun.status < 300 && tmpBody.Success === true && !tmpBody.HasTaskErrors;
	let tmpCount = extractElementCount(tmpBody);

	console.log('---- run result ----');
	console.log('  HTTP ' + tmpRun.status + '  Success=' + tmpBody.Success + '  HasTaskErrors=' + tmpBody.HasTaskErrors + '  Status=' + tmpBody.Status);
	console.log('  exploded element rows (from manifest): ' + (tmpCount === null ? 'n/a' : tmpCount) + '  (expected ' + EXPECTED_ROWS + ')');
	if (tmpBody.Errors) { console.log('  Errors: ' + JSON.stringify(tmpBody.Errors).slice(0, 400)); }
	console.log('  TaskOutputs keys: ' + Object.keys(tmpBody.TaskOutputs || {}).join(', '));

	let tmpCountOk = (tmpCount === null) || (tmpCount === EXPECTED_ROWS);
	if (tmpOk && tmpCountOk)
	{
		console.log('PASS — UnnestRecords ran as a UV operation; ' + (tmpCount === null ? 'run succeeded' : tmpCount + ' element rows') + '.');
		process.exit(0);
	}
	console.log('FAIL — Success=' + tmpOk + ' countOk=' + tmpCountOk);
	process.exit(1);
})().catch((pErr) => { console.error('FAIL — seeder crashed: ' + pErr.message); process.exit(2); });
