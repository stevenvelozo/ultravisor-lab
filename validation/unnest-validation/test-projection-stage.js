#!/usr/bin/env node
'use strict';
/**
 * Host-driven test of the platform service's headlight-projection-stage UV operation
 * against the local lab (UV on http://localhost:54322). Proves the service's own
 * graph — MeadowProxy GET (source) -> DataMapperTransform:UnnestRecords -> MeadowProxy
 * PUT (target /Upserts) — runs end to end as a UV operation only (no data-mapper REST,
 * no direct beacon dispatch for the data movement). Mirrors scripts/operation-clone.js's
 * auth/register/trigger/poll. Setup dispatches (ListConnections/EnableEndpoint) are
 * test-harness conveniences; the data movement is the triggered UV operation.
 *
 *   node test-projection-stage.js
 */

const libHttp = require('http');
const libUrl = require('url');
const libFS = require('fs');
const libPath = require('path');

const UV_BASE  = process.env.UV_BASE || 'http://localhost:54322';
const UV_USER  = process.env.UV_USER || 'admin';
const UV_PASS  = process.env.UV_PASS || 'admin';
const SOURCE_BEACON = 'databeacon';
const TARGET_BEACON = 'databeacon';
const MAPPER_BEACON = 'data-mapper';
const CONN_NAME = 'main';
const buildProjectionStageGraph = require('./build-projection-graph.js');
const POLL_BUDGET_MS = 120000;

function httpJSON(pMethod, pUrlString, pBody, pCookie)
{
	let tmpUrl = libUrl.parse(pUrlString);
	let tmpData = pBody ? JSON.stringify(pBody) : '';
	let tmpHeaders = { 'Content-Type': 'application/json' };
	if (tmpData) { tmpHeaders['Content-Length'] = Buffer.byteLength(tmpData); }
	if (pCookie) { tmpHeaders['Cookie'] = pCookie; }
	return new Promise((pResolve, pReject) =>
	{
		let tmpReq = libHttp.request(
			{ hostname: tmpUrl.hostname, port: tmpUrl.port, path: tmpUrl.path, method: pMethod, headers: tmpHeaders },
			(pRes) =>
			{
				let tmpBuf = '';
				pRes.on('data', (c) => { tmpBuf += c; });
				pRes.on('end', () =>
				{
					let tmpJson = null;
					try { tmpJson = JSON.parse(tmpBuf); } catch (e) { /* not json */ }
					pResolve({ statusCode: pRes.statusCode, body: (tmpJson !== null) ? tmpJson : tmpBuf, setCookie: (pRes.headers['set-cookie'] || [])[0] || '' });
				});
			});
		tmpReq.on('error', pReject);
		tmpReq.setTimeout(POLL_BUDGET_MS, () => tmpReq.destroy(new Error('timeout ' + pMethod + ' ' + pUrlString)));
		if (tmpData) { tmpReq.write(tmpData); }
		tmpReq.end();
	});
}

function sleep(pMs) { return new Promise((r) => setTimeout(r, pMs)); }
const SESSION = { cookie: '' };

async function authenticate()
{
	let tmpRes = await httpJSON('POST', UV_BASE + '/1.0/Authenticate', { UserName: UV_USER, Password: UV_PASS });
	if (tmpRes.statusCode >= 400) { throw new Error('Authenticate HTTP ' + tmpRes.statusCode + ': ' + JSON.stringify(tmpRes.body)); }
	SESSION.cookie = (tmpRes.setCookie || '').split(';')[0].trim();
	if (!SESSION.cookie) { throw new Error('Authenticate returned no Set-Cookie'); }
}

async function dispatch(pCapability, pAction, pAffinityKey, pSettings, pTimeoutMs)
{
	let tmpRes = await httpJSON('POST', UV_BASE + '/Beacon/Work/Dispatch',
		{ Capability: pCapability, Action: pAction, AffinityKey: pAffinityKey, TimeoutMs: pTimeoutMs || 60000, Settings: pSettings }, SESSION.cookie);
	if (tmpRes.statusCode >= 400) { throw new Error(pCapability + ':' + pAction + ' HTTP ' + tmpRes.statusCode + ': ' + JSON.stringify(tmpRes.body)); }
	return (tmpRes.body && tmpRes.body.Outputs) || {};
}

async function resolveConnId()
{
	for (let i = 0; i < 45; i++)
	{
		try
		{
			let tmpOut = await dispatch('DataBeaconAccess', 'ListConnections', SOURCE_BEACON, {}, 30000);
			let tmpMatch = (tmpOut.Connections || []).find((c) => c && c.Name === CONN_NAME);
			if (tmpMatch && tmpMatch.IDBeaconConnection) { return tmpMatch.IDBeaconConnection; }
		}
		catch (e) { /* beacon / bootstrap not ready yet */ }
		process.stdout.write('c');
		await sleep(2000);
	}
	throw new Error('connection "' + CONN_NAME + '" did not appear on ' + SOURCE_BEACON + ' within budget');
}

async function registerOperation()
{
	let tmpDef = buildProjectionStageGraph(
	{
		Hash: 'headlight-projection-stage-unnest-validation',
		Name: 'Projection stage: Document -> MoistureReading (UnnestRecords)',
		TransformAction: 'UnnestRecords',
		OperationConfiguration: UNNEST_CFG,
		MapperBeacon: MAPPER_BEACON,
		TargetBeacon: TARGET_BEACON,
		TargetConnectionHash: CONN_NAME,
		TargetEntity: 'MoistureReading',
		TargetGUIDName: 'GUIDMoistureReading'
	});
	let tmpRes = await httpJSON('POST', UV_BASE + '/Operation', tmpDef, SESSION.cookie);
	if (tmpRes.statusCode >= 400) { throw new Error('POST /Operation HTTP ' + tmpRes.statusCode + ': ' + JSON.stringify(tmpRes.body)); }
	return tmpDef.Hash;
}

async function triggerOperation(pHash, pParameters)
{
	let tmpRes = await httpJSON('POST', UV_BASE + '/Operation/' + pHash + '/Trigger', { Parameters: pParameters, Async: true, TimeoutMs: POLL_BUDGET_MS }, SESSION.cookie);
	if (tmpRes.statusCode >= 400) { throw new Error('Trigger HTTP ' + tmpRes.statusCode + ': ' + JSON.stringify(tmpRes.body)); }
	let tmpRunHash = tmpRes.body && (tmpRes.body.RunHash || tmpRes.body.Hash);
	if (!tmpRunHash) { throw new Error('Trigger returned no RunHash: ' + JSON.stringify(tmpRes.body)); }
	return tmpRunHash;
}

function isTerminal(pStatus) { return /^(complete|succeeded|failed|error|stalled|abandoned)$/i.test(String(pStatus || '')); }

async function pollManifest(pRunHash)
{
	let tmpWaited = 0;
	while (tmpWaited < POLL_BUDGET_MS)
	{
		await sleep(2000); tmpWaited += 2000;
		let tmpRes = await httpJSON('GET', UV_BASE + '/Manifest/' + pRunHash + '?inline=outputs', null, SESSION.cookie);
		let tmpManifest = (tmpRes.body && (tmpRes.body.Manifest || tmpRes.body)) || {};
		if (isTerminal(tmpManifest.Status)) { return tmpManifest; }
		process.stdout.write('.');
	}
	return null;
}

const UNNEST_CFG =
{
	Entity: 'MoistureReading', GUIDName: 'GUIDMoistureReading',
	GUIDTemplate: 'MR_{~D:Record.SampleID~}_{~D:Record.ElementIndex~}',
	ArrayPath: 'MoistureTable',
	ParentCarry: { SampleID: '{~D:Record.SampleID~}', ElementIndex: '{~D:Record.ElementIndex~}' },
	ElementProjection: { Layer: '{~D:Element.Layer~}', MoisturePct: '{~D:Element.MoisturePct~}', Pass: '{~D:Element.Pass~}' }
};

(async function main()
{
	console.log('=== headlight-projection-stage lab test ===  UV=' + UV_BASE);
	await authenticate();
	console.log('  ✓ authenticated to UV');

	let tmpConnId = await resolveConnId();
	console.log('  ✓ connection "' + CONN_NAME + '" = IDBeaconConnection ' + tmpConnId);

	// Test-harness setup: ensure source + target endpoints are enabled (idempotent).
	for (let tmpTable of ['Document', 'MoistureReading'])
	{
		try { await dispatch('DataBeaconManagement', 'EnableEndpoint', SOURCE_BEACON, { IDBeaconConnection: tmpConnId, TableName: tmpTable }, 60000); console.log('  ✓ endpoint enabled: ' + tmpTable); }
		catch (e) { console.log('  · enable ' + tmpTable + ' (' + e.message.slice(0, 80) + ')'); }
	}

	let tmpHash = await registerOperation();
	console.log('  ✓ registered operation ' + tmpHash);

	let tmpParams =
	{
		SourceBeacon: SOURCE_BEACON,
		ReadPath: '/1.0/' + CONN_NAME + '/Documents/0/1000'
	};
	console.log('  → trigger with ReadPath=' + tmpParams.ReadPath + '  WritePath=' + tmpParams.WritePath);
	let tmpRunHash = await triggerOperation(tmpHash, tmpParams);
	console.log('  ✓ run ' + tmpRunHash + ' — polling…');

	let tmpManifest = await pollManifest(tmpRunHash);
	console.log('');
	if (!tmpManifest) { console.log('FAIL — run did not reach terminal status within budget'); process.exit(1); }

	let tmpTO = tmpManifest.TaskOutputs || {};
	console.log('---- manifest ----  Status=' + tmpManifest.Status + '  errors=' + JSON.stringify(tmpManifest.Errors || []).slice(0, 200));
	console.log('  read.Body (first 200): ' + String((tmpTO.read || {}).Body || '').slice(0, 200));
	console.log('  read.Status: ' + (tmpTO.read || {}).Status);
	console.log('  transform keys: ' + Object.keys(tmpTO.transform || {}).join(','));
	console.log('  transform.Result (first 200): ' + String((tmpTO.transform || {}).Result || '').slice(0, 200));
	console.log('  transform.RecordCount/ElementCount: ' + (tmpTO.transform || {}).RecordCount + '/' + (tmpTO.transform || {}).ElementCount);
	console.log('  comprehension keys: ' + Object.keys(tmpTO.comprehension || {}).join(','));
	console.log('  write keys: ' + Object.keys(tmpTO.write || {}).join(','));
	console.log('  write.Written/Errors: ' + (tmpTO.write || {}).Written + '/' + (tmpTO.write || {}).Errors);

	let tmpOk = /^(complete|succeeded)$/i.test(String(tmpManifest.Status)) && (tmpManifest.Errors || []).length === 0;
	console.log(tmpOk ? 'RUN COMPLETE (verify row count separately)' : 'RUN NOT CLEAN — inspect the node outputs above');
	process.exit(tmpOk ? 0 : 1);
})().catch((e) => { console.error('FAIL — ' + e.message); process.exit(2); });
