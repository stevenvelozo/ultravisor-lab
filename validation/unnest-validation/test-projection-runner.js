#!/usr/bin/env node
'use strict';
/**
 * Lab validation of the platform service's ProjectionOperationRunner (the
 * synth-pattern contract): addresses in, mapper-compiled UV operation out,
 * UV-only trigger/poll, counts from the manifest.
 *
 *   node test-projection-runner.js
 */
const DataSourceRegistry = require('/home/alex/dev/headlight/services/platform_data_operations/source/DataSourceRegistry.js');
const ProjectionOperationRunner = require('/home/alex/dev/headlight/services/platform_data_operations/source/ProjectionOperationRunner.js');

const tmpFableStub =
{
	settings:
	{
		DataSources:
		{
			lab: { BeaconName: 'databeacon', IDBeaconConnection: 2, ConnectionHash: 'main', Kind: 'mysql', Writable: true, Description: 'lab MySQL (source+target)' }
		},
		Ultravisor:
		{
			URL: 'http://localhost:54322', UserName: 'admin', Password: 'admin',
			MapperBeaconName: 'data-mapper', PollIntervalMs: 2000, PollBudgetMs: 120000
		}
	},
	log:
	{
		info: (...a) => console.log('  [info]', ...a),
		warn: (...a) => console.log('  [warn]', ...a),
		error: (...a) => console.log('  [error]', ...a),
		fatal: (...a) => console.log('  [FATAL→page]', ...a)
	}
};

const STAGE =
{
	Hash: 'runner-unnest-moisture',
	Name: 'Runner validation: Document -> MoistureReading (Unnest)',
	OperationType: 'Unnest',
	Source: 'lab/Document',
	Target: 'lab/MoistureReading',
	Scope: 'runner-validation',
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

(async function main()
{
	const tmpRegistry = new DataSourceRegistry(tmpFableStub);
	const tmpRunner = new ProjectionOperationRunner(tmpFableStub, tmpRegistry);

	console.log('=== ProjectionOperationRunner lab validation ===');
	await tmpRunner.ensureSourceEndpoint(STAGE);
	const tmpEnsured = await tmpRunner.ensureProjectionOperation(STAGE);
	console.log('  ✓ OperationConfig ensured: id=' + tmpEnsured.IDOperationConfig + '  CompiledOperationHash=' + tmpEnsured.CompiledOperationHash);

	const tmpResult = await tmpRunner.runCompiledOperation(tmpEnsured.CompiledOperationHash, STAGE);
	console.log('---- run result ----');
	console.log(JSON.stringify(tmpResult, null, 1));

	const tmpOk = tmpResult.Success && tmpResult.RowsWritten === 3 && tmpResult.RowsErrored === 0;
	console.log(tmpOk ? 'PASS — runner: addresses -> mapper-compiled UV operation -> 3 rows written' : 'FAIL');
	process.exit(tmpOk ? 0 : 1);
})().catch((pError) => { console.error('FAIL —', pError.message); process.exit(2); });
