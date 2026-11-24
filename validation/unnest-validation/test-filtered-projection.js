#!/usr/bin/env node
'use strict';
/**
 * Lab validation of the source read-locator: a projection whose Source address
 * carries a FilteredTo filter must only read the matching rows. Source
 * 'lab/Document/FilteredTo/FBV~SampleID~EQ~S-100' selects ONE document
 * (2 MoistureTable elements) of the four.
 *
 *   node test-filtered-projection.js
 */
const DataSourceRegistry = require('/home/alex/dev/headlight/services/platform_data_operations/source/DataSourceRegistry.js');
const ProjectionOperationRunner = require('/home/alex/dev/headlight/services/platform_data_operations/source/ProjectionOperationRunner.js');

const tmpFableStub =
{
	settings:
	{
		DataSources: { lab: { BeaconName: 'databeacon', IDBeaconConnection: 2, ConnectionHash: 'main', Kind: 'mysql', Writable: true } },
		Ultravisor: { URL: 'http://localhost:54322', UserName: 'admin', Password: 'admin', MapperURL: 'http://localhost:28395', PollIntervalMs: 2000, PollBudgetMs: 120000 }
	},
	log: { info: () => {}, warn: (...a) => console.log('  [warn]', ...a), error: (...a) => console.log('  [error]', ...a), fatal: (...a) => console.log('  [FATAL→page]', ...a) }
};

const STAGE =
{
	Hash: 'filtered-unnest-s100',
	Name: 'Filtered: only S-100 readings',
	OperationType: 'Unnest',
	Source: 'lab/Document/FilteredTo/FBV~SampleID~EQ~S-100',
	Target: 'lab/MoistureReading',
	Scope: 'filter-validation',
	OperationConfiguration:
	{
		Entity: 'MoistureReading', GUIDName: 'GUIDMoistureReading',
		GUIDTemplate: 'MR_{~D:Record.SampleID~}_{~D:Record.ElementIndex~}',
		ArrayPath: 'MoistureTable',
		ParentCarry: { SampleID: '{~D:Record.SampleID~}', ElementIndex: '{~D:Record.ElementIndex~}' },
		ElementProjection: { Layer: '{~D:Element.Layer~}', MoisturePct: '{~D:Element.MoisturePct~}', Pass: '{~D:Element.Pass~}' }
	}
};

(async function main()
{
	console.log('=== filtered-source projection validation ===');
	const tmpRegistry = new DataSourceRegistry(tmpFableStub);
	const tmpRunner = new ProjectionOperationRunner(tmpFableStub, tmpRegistry);
	const tmpResult = await tmpRunner.runProjection(STAGE);
	console.log(JSON.stringify({ Success: tmpResult.Success, RowsRead: tmpResult.RowsRead, RowsWritten: tmpResult.RowsWritten, RowsErrored: tmpResult.RowsErrored }, null, 1));
	const tmpOk = tmpResult.Success && tmpResult.RowsRead === 1 && tmpResult.RowsWritten === 2;
	console.log(tmpOk ? 'PASS — filter narrowed the read to 1 document and wrote its 2 elements' : 'FAIL');
	process.exit(tmpOk ? 0 : 1);
})().catch((pError) => { console.error('FAIL —', pError.message); process.exit(2); });
