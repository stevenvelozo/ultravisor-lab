#!/usr/bin/env node
'use strict';
/**
 * Lab validation of the catalog stack: real UV discovery (ListConnections /
 * ListTables / Introspect) against the lab databeacon, plus the meadow model
 * provider against the REAL generated 316-table model, assembled by the
 * CatalogBuilder.
 *
 *   node test-catalog-discovery.js
 */
const SVC = '/home/alex/dev/headlight/services/platform_data_operations/source';
const DataSourceRegistry = require(`${SVC}/DataSourceRegistry.js`);
const UltravisorDiscoveryClient = require(`${SVC}/catalog/UltravisorDiscoveryClient.js`);
const SqlIntrospectProvider = require(`${SVC}/catalog/SqlIntrospectProvider.js`);
const MeadowModelProvider = require(`${SVC}/catalog/MeadowModelProvider.js`);
const CatalogBuilder = require(`${SVC}/catalog/CatalogBuilder.js`);

const tmpFableStub =
{
	settings:
	{
		DataSources:
		{
			lab: { BeaconName: 'databeacon', IDBeaconConnection: 2, ConnectionHash: 'main', Kind: 'mysql', Writable: true, Description: 'lab MySQL' },
			headlight_api: { BeaconName: 'mpi', IDBeaconConnection: 1, ConnectionHash: 'h', Kind: 'meadow', Writable: false, Description: 'meadow model' }
		},
		Ultravisor: { URL: 'http://localhost:54322', UserName: 'admin', Password: 'admin' },
		DataCatalog: {}
	},
	log: { info: () => {}, warn: (...a) => console.log('  [warn]', ...a), error: (...a) => console.log('  [error]', ...a) }
};

let gFail = 0;
function check(pLabel, pCond, pDetail)
{
	if (pCond) { console.log('[ok]   ' + pLabel); }
	else { gFail++; console.log('[fail] ' + pLabel + (pDetail !== undefined ? ' -> ' + JSON.stringify(pDetail).slice(0, 200) : '')); }
}

(async function main()
{
	console.log('=== catalog discovery lab validation ===');
	const tmpDiscovery = new UltravisorDiscoveryClient(tmpFableStub);
	const tmpConnections = await tmpDiscovery.listConnections('databeacon');
	const tmpMain = tmpConnections.find((pConn) => pConn && pConn.Name === 'main');
	check('discovery: lists the lab connection', !!tmpMain, tmpConnections.map((c) => c.Name));

	const tmpRegistry = new DataSourceRegistry(tmpFableStub);
	tmpRegistry.sources.lab.IDBeaconConnection = tmpMain.IDBeaconConnection;
	const tmpBuilder = new CatalogBuilder(tmpFableStub, tmpRegistry,
		{ Meadow: new MeadowModelProvider(tmpFableStub), Sql: new SqlIntrospectProvider(tmpFableStub, tmpDiscovery) });

	const tmpCatalog = await tmpBuilder.getCatalog();
	check('lab source lists the three tables', JSON.stringify(tmpCatalog.Sources.lab.Datasets) === JSON.stringify([ 'Document', 'MoistureReading', 'MoistureStats' ]), tmpCatalog.Sources.lab);
	check('meadow source lists the real model (316 datasets)', tmpCatalog.Sources.headlight_api.DatasetCount === 316, tmpCatalog.Sources.headlight_api.DatasetCount);
	check('capabilities differ by kind', tmpCatalog.Sources.lab.Capabilities.SQL === true && tmpCatalog.Sources.headlight_api.Capabilities.RowAuth === true);

	const tmpReading = await tmpBuilder.describeAddress('lab/MoistureReading');
	const tmpPct = (tmpReading.Columns || []).find((pColumn) => pColumn.Name === 'MoisturePct');
	check('introspected MoistureReading has MoisturePct (number)', !!tmpPct && tmpPct.JSONType === 'number', tmpPct);
	check('introspected identifier is the PK', tmpReading.Identifier === 'IDMoistureReading', tmpReading.Identifier);

	const tmpDocument = await tmpBuilder.describeAddress('headlight_api/Document');
	const tmpFormData = (tmpDocument.Columns || []).find((pColumn) => pColumn.Name === 'FormDataJSON');
	check('real-model Document carries the FormDataJSON deviation', !!tmpFormData && !!tmpFormData.Deviation && tmpFormData.Deviation.SurfacedAs === 'FormData', tmpFormData);
	check('real-model Document has FK joins (CreatingIDUser -> IDUser)', (tmpDocument.Columns.find((pColumn) => pColumn.Name === 'CreatingIDUser') || {}).Join === 'IDUser');

	console.log('\n' + (gFail === 0 ? 'PASS' : 'FAIL') + ' — ' + gFail + ' failure(s)');
	process.exit(gFail === 0 ? 0 : 1);
})().catch((pError) => { console.error('FAIL —', pError.message); process.exit(2); });
