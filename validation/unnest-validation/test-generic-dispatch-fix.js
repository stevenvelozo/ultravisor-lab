#!/usr/bin/env node
'use strict';
/**
 * Regression proof for the UV beacon-dispatch resume fix (ResumeEventName
 * 'complete' -> 'Complete'). Re-runs the generic-dispatch projection graph
 * that previously stranded everything downstream of the first beacon-dispatch
 * node (the run reported Complete while transform/write never ran).
 *
 * Graph: read (MeadowProxy GET) -> transform (generic beacon-dispatch ->
 * DataMapperTransform:UnnestRecords) -> write (generic beacon-dispatch ->
 * DataMapperRecords:WriteRecords). With the fix, all three nodes run and
 * 3 element rows land in MoistureReading.
 *
 *   node test-generic-dispatch-fix.js
 */

const libHttp = require('http');

const UV_BASE = process.env.UV_BASE || 'http://localhost:54322';
const POLL_BUDGET_MS = 120000;

function req(pMethod, pPath, pBody, pCookie)
{
	return new Promise((pResolve, pReject) =>
	{
		const tmpData = pBody ? JSON.stringify(pBody) : '';
		const tmpHeaders = { 'Content-Type': 'application/json' };
		if (tmpData) { tmpHeaders['Content-Length'] = Buffer.byteLength(tmpData); }
		if (pCookie) { tmpHeaders['Cookie'] = pCookie; }
		const tmpUrl = new URL(UV_BASE + pPath);
		const tmpReq = libHttp.request({ hostname: tmpUrl.hostname, port: tmpUrl.port, path: tmpUrl.pathname + tmpUrl.search, method: pMethod, headers: tmpHeaders }, (pRes) =>
		{
			let tmpBuf = '';
			pRes.on('data', (c) => { tmpBuf += c; });
			pRes.on('end', () => { let j = null; try { j = JSON.parse(tmpBuf); } catch (e) { /* raw */ } pResolve({ status: pRes.statusCode, body: (j !== null) ? j : tmpBuf, cookie: (pRes.headers['set-cookie'] || [])[0] || '' }); });
		});
		tmpReq.on('error', pReject);
		tmpReq.setTimeout(60000, () => tmpReq.destroy(new Error('timeout ' + pPath)));
		if (tmpData) { tmpReq.write(tmpData); }
		tmpReq.end();
	});
}

function sleep(pMs) { return new Promise((r) => setTimeout(r, pMs)); }

const UNNEST_CFG =
{
	Entity: 'MoistureReading', GUIDName: 'GUIDMoistureReading',
	GUIDTemplate: 'MR_{~D:Record.SampleID~}_{~D:Record.ElementIndex~}',
	ArrayPath: 'MoistureTable',
	ParentCarry: { SampleID: '{~D:Record.SampleID~}', ElementIndex: '{~D:Record.ElementIndex~}' },
	ElementProjection: { Layer: '{~D:Element.Layer~}', MoisturePct: '{~D:Element.MoisturePct~}', Pass: '{~D:Element.Pass~}' }
};

function dispatchNode(pHash, pTitle, pData)
{
	return { Hash: pHash, Type: 'beacon-dispatch', X: 0, Y: 0, Width: 220, Height: 120, Title: pTitle,
		Ports:
		[
			{ Hash: pHash + '-Trigger', Direction: 'input', Side: 'left-bottom', Label: 'Trigger' },
			{ Hash: pHash + '-Complete', Direction: 'output', Side: 'right-bottom', Label: 'Complete' },
			{ Hash: pHash + '-Error', Direction: 'output', Side: 'bottom', Label: 'Error' }
		],
		Data: pData };
}

const GRAPH =
{
	Hash: 'generic-dispatch-resume-fix-proof',
	Name: 'Generic beacon-dispatch resume fix proof',
	Version: '1.0.0',
	Graph:
	{
		Nodes:
		[
			{ Hash: 'start', Type: 'start', X: 0, Y: 0, Width: 100, Height: 60, Title: 'Start', Ports: [ { Hash: 'start-out', Direction: 'output', Side: 'right-bottom', Label: 'Out' } ], Data: {} },
			{ Hash: 'read', Type: 'beacon-meadowproxy-request', X: 0, Y: 0, Width: 220, Height: 120, Title: 'Read',
			  Ports: [ { Hash: 'read-Trigger', Direction: 'input', Side: 'left-bottom', Label: 'Trigger' }, { Hash: 'read-Complete', Direction: 'output', Side: 'right-bottom', Label: 'Complete' }, { Hash: 'read-Error', Direction: 'output', Side: 'bottom', Label: 'Error' } ],
			  Data: { AffinityKey: 'databeacon', Method: 'GET', Path: '/1.0/main/Documents/0/1000', Body: '', RemoteUser: '' } },
			dispatchNode('transform', 'Unnest (generic dispatch)',
			{
				RemoteCapability: 'DataMapperTransform', RemoteAction: 'UnnestRecords', AffinityKey: 'data-mapper', TimeoutMs: 60000,
				InputData: '{"Records": {~D:Record.TaskOutput.read.Body~}, "OperationConfiguration": {~D:Record.Operation.OperationConfigurationJSON~}}'
			}),
			dispatchNode('write', 'WriteRecords (generic dispatch)',
			{
				RemoteCapability: 'DataMapperRecords', RemoteAction: 'WriteRecords', AffinityKey: 'data-mapper', TimeoutMs: 60000,
				InputData: '{"TargetBeaconName": "databeacon", "ConnectionHash": "main", "Entity": "MoistureReading", "GUIDName": "GUIDMoistureReading", "Records": {~D:Record.TaskOutput.transform.Result~}}'
			}),
			{ Hash: 'end', Type: 'end', X: 0, Y: 0, Width: 100, Height: 60, Title: 'End', Ports: [ { Hash: 'end-in', Direction: 'input', Side: 'left-bottom', Label: 'In' } ], Data: {} }
		],
		Connections:
		[
			{ SourceNodeHash: 'start', SourcePortHash: 'start-out', TargetNodeHash: 'read', TargetPortHash: 'read-Trigger' },
			{ SourceNodeHash: 'read', SourcePortHash: 'read-Complete', TargetNodeHash: 'transform', TargetPortHash: 'transform-Trigger' },
			{ SourceNodeHash: 'transform', SourcePortHash: 'transform-Complete', TargetNodeHash: 'write', TargetPortHash: 'write-Trigger' },
			{ SourceNodeHash: 'write', SourcePortHash: 'write-Complete', TargetNodeHash: 'end', TargetPortHash: 'end-in' }
		],
		ViewState: { PanX: 0, PanY: 0, Zoom: 1 }
	}
};

(async function main()
{
	const tmpAuth = await req('POST', '/1.0/Authenticate', { UserName: 'admin', Password: 'admin' });
	const tmpCookie = (tmpAuth.cookie || '').split(';')[0];
	console.log('auth:', tmpAuth.status);

	const tmpReg = await req('POST', '/Operation', GRAPH, tmpCookie);
	console.log('register:', tmpReg.status);

	const tmpTrig = await req('POST', '/Operation/' + GRAPH.Hash + '/Trigger', { Parameters: { OperationConfigurationJSON: JSON.stringify(UNNEST_CFG) }, Async: true, TimeoutMs: POLL_BUDGET_MS }, tmpCookie);
	const tmpRunHash = tmpTrig.body && (tmpTrig.body.RunHash || tmpTrig.body.Hash);
	console.log('trigger:', tmpTrig.status, 'run:', tmpRunHash);

	let tmpManifest = null;
	for (let tmpWaited = 0; tmpWaited < POLL_BUDGET_MS; tmpWaited += 2000)
	{
		await sleep(2000);
		const tmpRes = await req('GET', '/Manifest/' + tmpRunHash + '?inline=outputs', null, tmpCookie);
		const tmpM = (tmpRes.body && (tmpRes.body.Manifest || tmpRes.body)) || {};
		if (/^(complete|succeeded|failed|error|stalled|abandoned)$/i.test(String(tmpM.Status))) { tmpManifest = tmpM; break; }
		process.stdout.write('.');
	}
	console.log('');
	if (!tmpManifest) { console.log('FAIL — no terminal status'); process.exit(1); }

	const tmpTO = tmpManifest.TaskOutputs || {};
	const tmpTransformRan = !!(tmpTO.transform && Object.keys(tmpTO.transform).length);
	const tmpWriteRan = !!(tmpTO.write && Object.keys(tmpTO.write).length);
	console.log('Status=' + tmpManifest.Status + '  transform ran=' + tmpTransformRan + ' (ElementCount=' + (tmpTO.transform || {}).ElementCount + ')  write ran=' + tmpWriteRan + ' (Written=' + (tmpTO.write || {}).Written + ')');

	const tmpOk = /^complete$/i.test(String(tmpManifest.Status)) && tmpTransformRan && tmpWriteRan && (tmpTO.write || {}).Written === 3;
	console.log(tmpOk
		? 'PASS — generic beacon-dispatch nodes now chain (resume fix verified end to end)'
		: 'FAIL — downstream nodes still stranded');
	process.exit(tmpOk ? 0 : 1);
})().catch((e) => { console.error('FAIL —', e.message); process.exit(2); });
