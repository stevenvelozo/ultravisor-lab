#!/usr/bin/env node
'use strict';
/**
 * Lab validation of ProjectionPipelineRunner: a TWO-STAGE pipeline where
 * stage 2's source is stage 1's target —
 *   1. Unnest       lab/Document        -> lab/MoistureReading  (1->N explode)
 *   2. Aggregation  lab/MoistureReading -> lab/MoistureStats    (GROUP BY SampleID)
 * Both stages run as mapper-compiled UV operations via the synth contract.
 *
 *   node test-pipeline-runner.js
 */
const libHttp = require('http');
const DataSourceRegistry = require('/home/alex/dev/headlight/services/platform_data_operations/source/DataSourceRegistry.js');
const ProjectionOperationRunner = require('/home/alex/dev/headlight/services/platform_data_operations/source/ProjectionOperationRunner.js');
const ProjectionPipelineRunner = require('/home/alex/dev/headlight/services/platform_data_operations/source/ProjectionPipelineRunner.js');

const MAPPER = 'http://localhost:28395';

const tmpFableStub =
{
	settings:
	{
		DataSources: { lab: { BeaconName: 'databeacon', IDBeaconConnection: 2, ConnectionHash: 'main', Kind: 'mysql', Writable: true } },
		Ultravisor: { URL: 'http://localhost:54322', UserName: 'admin', Password: 'admin', MapperURL: MAPPER, PollIntervalMs: 2000, PollBudgetMs: 120000 }
	},
	log: { info: (...a) => console.log('  [info]', ...a), warn: (...a) => console.log('  [warn]', ...a), error: (...a) => console.log('  [error]', ...a), fatal: (...a) => console.log('  [FATAL→page]', ...a) }
};

const STAGES =
[
	{
		Hash: 'pipe-unnest-moisture', Name: 'MoistureReadings', OperationType: 'Unnest',
		Source: 'lab/Document', Target: 'lab/MoistureReading', Scope: 'pipeline-validation',
		OperationConfiguration:
		{
			Entity: 'MoistureReading', GUIDName: 'GUIDMoistureReading',
			GUIDTemplate: 'MR_{~D:Record.SampleID~}_{~D:Record.ElementIndex~}',
			ArrayPath: 'MoistureTable',
			ParentCarry: { SampleID: '{~D:Record.SampleID~}', ElementIndex: '{~D:Record.ElementIndex~}' },
			ElementProjection: { Layer: '{~D:Element.Layer~}', MoisturePct: '{~D:Element.MoisturePct~}', Pass: '{~D:Element.Pass~}' }
		}
	},
	{
		Hash: 'pipe-aggregate-moisture', Name: 'MoistureStats', OperationType: 'Aggregation',
		Source: 'lab/MoistureReading', Target: 'lab/MoistureStats', Scope: 'pipeline-validation',
		OperationConfiguration:
		{
			Entity: 'MoistureStats', GUIDName: 'GUIDMoistureStats',
			GUIDTemplate: 'MS_{~D:Record.SampleID~}',
			GroupBy: [ 'SampleID' ],
			Aggregates: [ { Source: 'MoisturePct', Function: 'Sum', As: 'MoistureSum' }, { Source: '*', Function: 'Count', As: 'SampleCount' } ]
		}
	}
];

function req(pMethod, pPath, pBody)
{
	return new Promise((pResolve, pReject) =>
	{
		const tmpData = pBody ? JSON.stringify(pBody) : '';
		const tmpURL = new URL(MAPPER + pPath);
		const tmpHeaders = { 'Content-Type': 'application/json' };
		if (tmpData) { tmpHeaders['Content-Length'] = Buffer.byteLength(tmpData); }
		const r = libHttp.request({ hostname: tmpURL.hostname, port: tmpURL.port, path: tmpURL.pathname + tmpURL.search, method: pMethod, headers: tmpHeaders }, (pRes) =>
		{
			let b = ''; pRes.on('data', (c) => { b += c; });
			pRes.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) { } pResolve({ status: pRes.statusCode, body: (j !== null) ? j : b }); });
		});
		r.on('error', pReject);
		if (tmpData) { r.write(tmpData); }
		r.end();
	});
}

async function enableEndpoints()
{
	// Test-harness setup: discover the connection + enable CRUD endpoints for
	// every table the pipeline reads or writes.
	for (let i = 0; i < 60; i++)
	{
		const tmpRes = await req('GET', '/mapper/beacon/databeacon/connections');
		const tmpMatch = ((tmpRes.body && tmpRes.body.Connections) || []).find((c) => c && c.Name === 'main');
		if (tmpMatch)
		{
			await req('POST', '/mapper/beacon/databeacon/introspect', { IDBeaconConnection: tmpMatch.IDBeaconConnection });
			for (const tmpTable of [ 'Document', 'MoistureReading', 'MoistureStats' ])
			{
				await req('POST', '/mapper/admin/enable-endpoint', { BeaconName: 'databeacon', IDBeaconConnection: tmpMatch.IDBeaconConnection, TableName: tmpTable });
				console.log('  ✓ endpoint enabled: ' + tmpTable);
			}
			return;
		}
		await new Promise((fR) => setTimeout(fR, 2000));
	}
	throw new Error('bootstrap connection did not appear');
}

(async function main()
{
	console.log('=== ProjectionPipelineRunner lab validation (2 stages) ===');
	await enableEndpoints();
	const tmpRegistry = new DataSourceRegistry(tmpFableStub);
	const tmpStageRunner = new ProjectionOperationRunner(tmpFableStub, tmpRegistry);
	const tmpPipelineRunner = new ProjectionPipelineRunner(tmpFableStub, tmpStageRunner);

	const tmpResult = await tmpPipelineRunner.runPipeline({ Name: 'MoisturePipeline', Stages: STAGES });
	console.log('---- gross result ----');
	console.log(JSON.stringify({ Success: tmpResult.Success, GrossStatus: tmpResult.GrossStatus, StagesSucceeded: tmpResult.StagesSucceeded, Failure: tmpResult.Failure }, null, 1));
	for (const tmpStage of tmpResult.StageResults)
	{
		console.log(`  stage ${tmpStage.StageSequence} [${tmpStage.Name}] ${tmpStage.Status}: read=${tmpStage.RowsRead} written=${tmpStage.RowsWritten} errored=${tmpStage.RowsErrored}`);
	}
	const tmpOk = tmpResult.Success && tmpResult.StageResults[0].RowsWritten === 3 && tmpResult.StageResults[1].RowsWritten === 2;
	console.log(tmpOk ? 'PASS — two-stage pipeline: unnest (3 readings) -> aggregate (2 stats rows)' : 'FAIL');
	process.exit(tmpOk ? 0 : 1);
})().catch((pError) => { console.error('FAIL —', pError.message); process.exit(2); });
