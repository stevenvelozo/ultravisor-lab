/**
 * Assertion probe for the ultravisor-lab "datamapper-remote-source" stack.
 *
 * Wires the stack up (beacon connections, introspection, endpoints) and then
 * drives retold-data-mapper's `DataMapperRecords` capability through
 * Ultravisor against a remote-fronted, row-level-authenticated source —
 * the shape that `headlight_api` has and a plain lab databeacon does not.
 *
 * Four assertions, each with its own positive control:
 *
 *   A  baseline       direct read of the MySQL-backed source beacon with an
 *                     INN list — proves the filter itself is well-formed
 *   B  session pull   PullRecords through the remote-fronting beacon with a
 *                     forwarded session — proves the mesh hop can carry it
 *   C  INN pull       the same pull with the INN list as the read locator —
 *                     fails when the MeadowEndpoints dialect re-serializes
 *                     the list as a scalar FBV stanza
 *   D  clone          CloneStream over the same source — fails when the
 *                     handler doesn't forward the run's session, so the
 *                     row-authenticated upstream returns nothing
 *
 * Exits 0 when every assertion passes, 1 otherwise. Read the verdict with
 *   docker logs <project>-datamapper-defect-probe-1
 */
const libHTTP = require('http');

const UV_URL = process.env.UV_URL || 'http://ultravisor:54321';
const SOURCE_BEACON_URL = process.env.SOURCE_BEACON_URL || 'http://databeacon-source:8389';
const REMOTE_BEACON_URL = process.env.REMOTE_BEACON_URL || 'http://databeacon-remote:8389';
const GATE_URL = process.env.GATE_URL || 'http://session-gate:8390';
const AUTH_API_URL = process.env.AUTH_API_URL || 'http://authenticated-meadow-api:8397';

const SOURCE_BEACON_NAME = process.env.SOURCE_BEACON_NAME || 'source-databeacon';
const REMOTE_BEACON_NAME = process.env.REMOTE_BEACON_NAME || 'remote-databeacon';
const MAPPER_BEACON_NAME = process.env.MAPPER_BEACON_NAME || 'data-mapper-beacon';

const MYSQL_HOST = process.env.MYSQL_HOST || 'mysql';
const MYSQL_PORT = parseInt(process.env.MYSQL_PORT, 10) || 3306;
const MYSQL_USER = process.env.MYSQL_USER || 'root';
const MYSQL_PASSWORD = process.env.MYSQL_PASSWORD || '';
const MYSQL_DATABASE = process.env.MYSQL_DATABASE || 'customerdb';

const GATE_SESSION = process.env.GATE_SESSION || 'LAB-SESSION';
const SOURCE_CONNECTION_NAME = 'customerdb';
const SOURCE_CONNECTION_HASH = 'customerdb';
const REMOTE_CONNECTION_NAME = 'remote-customer-api';
const REMOTE_CONNECTION_HASH = 'remote-customer-api';
// Second connection on the same remote beacon, fronting the API that really
// enforces authorization rather than simulating it.
const AUTH_CONNECTION_NAME = 'authenticated-api';
const AUTH_CONNECTION_HASH = 'authenticated-api';
const AUTH_TARGET_ENTITY = 'CityMirrorSecure';

// Assertions E2 onward probe the WRITE leg against a real authorizer, which is
// a known-open question rather than a settled contract. They are reported on
// every run but only decide the exit code once STRICT_WRITE_AUTH is set —
// otherwise a stack that is doing its job would read as permanently broken.
const STRICT_WRITE_AUTH = (process.env.STRICT_WRITE_AUTH === '1' || process.env.STRICT_WRITE_AUTH === 'true');

// The seeded City table holds these; assertions compare against them so a
// reseed with a different row count is a one-line change.
const TOTAL_CITIES = parseInt(process.env.TOTAL_CITIES, 10) || 10;
const INN_KEYS = (process.env.INN_KEYS || '1,3,5');
const INN_EXPECTED = INN_KEYS.split(',').length;

const READY_TIMEOUT_MS = parseInt(process.env.READY_TIMEOUT_MS, 10) || 300000;

const _Results = [];

// ── HTTP ─────────────────────────────────────────────────────────

/**
 * Issue a JSON request and resolve with { Status, Body } where Body is the
 * parsed JSON when parseable and the raw string otherwise.
 *
 * @param {string} pURL - absolute URL
 * @param {string} pMethod - HTTP verb
 * @param {*} [pBody] - request body; objects are JSON-encoded
 * @return {Promise<{Status: number, Body: *}>}
 */
function request(pURL, pMethod, pBody, pExtraHeaders)
{
	return new Promise((fResolve, fReject) =>
	{
		let tmpParsed = new URL(pURL);
		let tmpPayload = (pBody === undefined || pBody === null)
			? '' : ((typeof (pBody) === 'string') ? pBody : JSON.stringify(pBody));
		let tmpHeaders = Object.assign({ 'Content-Type': 'application/json' }, pExtraHeaders || {});
		if (tmpPayload.length > 0)
		{
			tmpHeaders['Content-Length'] = Buffer.byteLength(tmpPayload);
		}
		let tmpRequest = libHTTP.request(
			{
				hostname: tmpParsed.hostname,
				port: tmpParsed.port,
				path: tmpParsed.pathname + tmpParsed.search,
				method: pMethod,
				headers: tmpHeaders,
				timeout: 600000
			},
			(pResponse) =>
			{
				let tmpChunks = [];
				pResponse.on('data', (pChunk) => { tmpChunks.push(pChunk); });
				pResponse.on('end', () =>
				{
					let tmpRaw = Buffer.concat(tmpChunks).toString();
					let tmpBody = tmpRaw;
					try { tmpBody = JSON.parse(tmpRaw); } catch (pError) { /* keep raw */ }
					return fResolve({ Status: pResponse.statusCode, Headers: pResponse.headers || {}, Body: tmpBody });
				});
			});
		tmpRequest.on('error', fReject);
		tmpRequest.on('timeout', () => { tmpRequest.destroy(new Error('request timed out')); });
		if (tmpPayload.length > 0)
		{
			tmpRequest.write(tmpPayload);
		}
		tmpRequest.end();
	});
}

function sleep(pMs)
{
	return new Promise((fResolve) => setTimeout(fResolve, pMs));
}

/**
 * Poll a predicate until it resolves truthy or the deadline passes.
 *
 * @param {string} pLabel - what we're waiting for (logged on each retry sweep)
 * @param {function(): Promise<boolean>} fCheck - the predicate
 */
async function waitFor(pLabel, fCheck)
{
	let tmpDeadline = Date.now() + READY_TIMEOUT_MS;
	let tmpAttempt = 0;
	while (Date.now() < tmpDeadline)
	{
		tmpAttempt++;
		try
		{
			if (await fCheck())
			{
				console.log(`  ready: ${pLabel} (after ${tmpAttempt} attempt(s))`);
				return;
			}
		}
		catch (pError)
		{
			/* not up yet */
		}
		if (tmpAttempt % 10 === 0)
		{
			console.log(`  waiting: ${pLabel} ...`);
		}
		await sleep(2000);
	}
	throw new Error(`timed out waiting for ${pLabel}`);
}

// ── Stack wiring ─────────────────────────────────────────────────

/**
 * Create (or reuse) a named connection on a databeacon, connect it,
 * introspect it, and enable REST endpoints for the given tables.
 *
 * @param {string} pBeaconURL - the databeacon's base URL
 * @param {string} pName - connection name (also the route hash)
 * @param {string} pType - retold-databeacon connection Type
 * @param {object} pConfig - the connection Config block
 * @param {Array<string>} pTables - tables to enable endpoints for
 * @return {Promise<number>} the IDBeaconConnection
 */
async function ensureConnection(pBeaconURL, pName, pType, pConfig, pTables)
{
	let tmpList = await request(`${pBeaconURL}/beacon/connections`, 'GET');
	let tmpExisting = ((tmpList.Body && tmpList.Body.Connections) || []).find((pC) => (pC.Name === pName));
	let tmpID = tmpExisting ? tmpExisting.IDBeaconConnection : 0;

	if (!tmpID)
	{
		let tmpCreated = await request(`${pBeaconURL}/beacon/connection`, 'POST',
			{
				Name: pName,
				Type: pType,
				Config: pConfig,
				AutoConnect: true,
				Description: 'Created by the ultravisor-lab datamapper-defect probe'
			});
		if (!tmpCreated.Body || !tmpCreated.Body.Success)
		{
			throw new Error(`connection create failed on ${pBeaconURL}: ${JSON.stringify(tmpCreated.Body)}`);
		}
		tmpID = tmpCreated.Body.Connection.IDBeaconConnection;
	}

	await request(`${pBeaconURL}/beacon/connection/${tmpID}/connect`, 'POST', {});
	let tmpIntrospect = await request(`${pBeaconURL}/beacon/connection/${tmpID}/introspect`, 'POST', {});
	if (tmpIntrospect.Body && tmpIntrospect.Body.Error)
	{
		throw new Error(`introspect failed on ${pBeaconURL} connection ${tmpID}: ${tmpIntrospect.Body.Error}`);
	}

	for (let i = 0; i < pTables.length; i++)
	{
		let tmpEnabled = await request(`${pBeaconURL}/beacon/endpoint/${tmpID}/${pTables[i]}/enable`, 'POST', {});
		if (tmpEnabled.Body && tmpEnabled.Body.Error)
		{
			throw new Error(`endpoint enable failed for ${pTables[i]} on ${pBeaconURL}: ${tmpEnabled.Body.Error}`);
		}
	}

	console.log(`  wired: ${pName} (#${tmpID}) on ${pBeaconURL} -> [${pTables.join(', ')}]`);
	return tmpID;
}

// ── Ultravisor operations ────────────────────────────────────────

function startNode()
{
	return { Hash: 'start', Type: 'start', X: 50, Y: 200, Width: 100, Height: 60, Title: 'Start',
		Ports: [ { Hash: 'start-eo-out', Direction: 'output', Side: 'right-bottom' } ] };
}

function endNode(pX)
{
	return { Hash: 'end', Type: 'end', X: pX, Y: 220, Width: 100, Height: 60, Title: 'End',
		Ports: [ { Hash: 'end-ei-in', Direction: 'input', Side: 'left-bottom' } ] };
}

/**
 * A one-node PullRecords graph — the read half of retold-data-mapper's
 * `Extraction` compile, isolated so the assertion is about the read and
 * nothing downstream of it.
 *
 * @param {string} pHash - UV operation hash
 * @param {string} pFilterExpression - meadow filter, or '' for an unfiltered pull
 * @param {string} [pConnectionHash] - source connection on the remote beacon; defaults to the session-gate-fronted one
 * @return {object} the UV operation graph
 */
function pullOperation(pHash, pFilterExpression, pConnectionHash)
{
	return {
		Hash: pHash,
		Name: pHash,
		Description: 'datamapper-defect probe: PullRecords through the remote-fronting beacon',
		Tags: [ 'lab', 'datamapper-defect-probe' ],
		Author: 'ultravisor-lab',
		Version: '1.0.0',
		Graph:
		{
			Nodes:
			[
				startNode(),
				{
					Hash: 'pull', Type: 'beacon-datamapperrecords-pullrecords',
					X: 220, Y: 180, Width: 220, Height: 140, Title: 'Pull City',
					Ports:
					[
						{ Hash: 'p-ei-Trigger', Direction: 'input', Side: 'left-bottom', Label: 'Trigger' },
						{ Hash: 'p-eo-Complete', Direction: 'output', Side: 'right-bottom', Label: 'Complete' },
						{ Hash: 'p-so-Result', Direction: 'output', Side: 'right-top', Label: 'Result' }
					],
					Data:
					{
						SourceBeaconName: REMOTE_BEACON_NAME,
						ConnectionHash: pConnectionHash || REMOTE_CONNECTION_HASH,
						Entity: 'City',
						BatchSize: 500,
						FilterExpression: pFilterExpression,
						SortField: 'IDCity',
						Session: '{~D:Record.Operation.Session~}',
						AffinityKey: MAPPER_BEACON_NAME,
						RequireAffinityMatch: true
					}
				},
				endNode(540)
			],
			Connections:
			[
				{ SourceNodeHash: 'start', SourcePortHash: 'start-eo-out', TargetNodeHash: 'pull', TargetPortHash: 'p-ei-Trigger' },
				{ SourceNodeHash: 'pull', SourcePortHash: 'p-eo-Complete', TargetNodeHash: 'end', TargetPortHash: 'end-ei-in' }
			],
			ViewState: { PanX: 0, PanY: 0, Zoom: 1 }
		}
	};
}

/**
 * The single-node CloneStream graph retold-data-mapper compiles a
 * `PassthroughClone` OperationConfig into.
 *
 * @param {string} pHash - UV operation hash
 * @param {object} [pTarget] - { ConnectionHash, Entity, GUIDName, SourceConnectionHash } overriding the
 *   unauthenticated defaults, so the same graph can be aimed at an authorizing target
 * @return {object} the UV operation graph
 */
function cloneOperation(pHash, pTarget)
{
	let tmpTarget = pTarget || {};
	let tmpTargetBeacon = tmpTarget.BeaconName || SOURCE_BEACON_NAME;
	let tmpTargetConnection = tmpTarget.ConnectionHash || SOURCE_CONNECTION_HASH;
	let tmpTargetEntity = tmpTarget.Entity || 'CityMirror';
	let tmpGUIDName = tmpTarget.GUIDName || 'GUIDCityMirror';
	let tmpSourceConnection = tmpTarget.SourceConnectionHash || REMOTE_CONNECTION_HASH;

	return {
		Hash: pHash,
		Name: pHash,
		Description: 'datamapper-defect probe: CloneStream from the remote-fronting beacon',
		Tags: [ 'lab', 'datamapper-defect-probe' ],
		Author: 'ultravisor-lab',
		Version: '1.0.0',
		Graph:
		{
			Nodes:
			[
				startNode(),
				{
					Hash: 'clone', Type: 'beacon-datamapperrecords-clonestream',
					X: 220, Y: 180, Width: 240, Height: 140, Title: 'Stream City -> CityMirror',
					Ports:
					[
						{ Hash: 'c-ei-Trigger', Direction: 'input', Side: 'left-bottom', Label: 'Trigger' },
						{ Hash: 'c-eo-Complete', Direction: 'output', Side: 'right-bottom', Label: 'Complete' }
					],
					Data:
					{
						SourceBeaconName: REMOTE_BEACON_NAME,
						SourceConnectionHash: tmpSourceConnection,
						SourceEntity: 'City',
						TargetBeaconName: tmpTargetBeacon,
						TargetConnectionHash: tmpTargetConnection,
						TargetEntity: tmpTargetEntity,
						GUIDName: tmpGUIDName,
						BatchSize: 500,
						SortField: 'IDCity',
						FilterExpression: '',
						WriteConcurrency: 1,
						OperationConfiguration: JSON.stringify(
							{
								GUIDTemplate: 'LABCITY_{~D:Record.IDCity~}',
								Projection:
								{
									SourceIDCity: '{~D:Record.IDCity~}',
									CityName: '{~D:Record.CityName~}',
									StateCode: '{~D:Record.StateCode~}',
									Population: '{~D:Record.Population~}'
								}
							}),
						Session: '{~D:Record.Operation.Session~}',
						AffinityKey: MAPPER_BEACON_NAME,
						RequireAffinityMatch: true
					}
				},
				endNode(540)
			],
			Connections:
			[
				{ SourceNodeHash: 'start', SourcePortHash: 'start-eo-out', TargetNodeHash: 'clone', TargetPortHash: 'c-ei-Trigger' },
				{ SourceNodeHash: 'clone', SourcePortHash: 'c-eo-Complete', TargetNodeHash: 'end', TargetPortHash: 'end-ei-in' }
			],
			ViewState: { PanX: 0, PanY: 0, Zoom: 1 }
		}
	};
}

/**
 * A one-node WriteRecords graph. Isolates the write leg from any read: the
 * records are literals, so whatever this reports is purely about whether the
 * target accepted the write.
 *
 * @param {string} pHash - UV operation hash
 * @param {string} pConnectionHash - target connection on the remote beacon
 * @param {Array<object>} pRecords - the records to write
 * @return {object} the UV operation graph
 */
function writeOperation(pHash, pConnectionHash, pRecords)
{
	return {
		Hash: pHash,
		Name: pHash,
		Description: 'datamapper-defect probe: WriteRecords into an authorizing target',
		Tags: [ 'lab', 'datamapper-defect-probe' ],
		Author: 'ultravisor-lab',
		Version: '1.0.0',
		Graph:
		{
			Nodes:
			[
				startNode(),
				{
					Hash: 'write', Type: 'beacon-datamapperrecords-writerecords',
					X: 220, Y: 180, Width: 240, Height: 140, Title: 'Upsert ' + AUTH_TARGET_ENTITY,
					Ports:
					[
						{ Hash: 'w-ei-Trigger', Direction: 'input', Side: 'left-bottom', Label: 'Trigger' },
						{ Hash: 'w-eo-Complete', Direction: 'output', Side: 'right-bottom', Label: 'Complete' },
						{ Hash: 'w-si-Comprehension', Direction: 'input', Side: 'left-top', Label: 'Comprehension' }
					],
					Data:
					{
						TargetBeaconName: REMOTE_BEACON_NAME,
						ConnectionHash: pConnectionHash,
						Entity: AUTH_TARGET_ENTITY,
						GUIDName: 'GUID' + AUTH_TARGET_ENTITY,
						Records: pRecords,
						BulkChunkSize: 500,
						Concurrency: 1,
						ResetMode: 'Append',
						Session: '{~D:Record.Operation.Session~}',
						AffinityKey: MAPPER_BEACON_NAME,
						RequireAffinityMatch: true
					}
				},
				endNode(540)
			],
			Connections:
			[
				{ SourceNodeHash: 'start', SourcePortHash: 'start-eo-out', TargetNodeHash: 'write', TargetPortHash: 'w-ei-Trigger' },
				{ SourceNodeHash: 'write', SourcePortHash: 'w-eo-Complete', TargetNodeHash: 'end', TargetPortHash: 'end-ei-in' }
			],
			ViewState: { PanX: 0, PanY: 0, Zoom: 1 }
		}
	};
}

/**
 * Register an operation graph on Ultravisor and trigger it synchronously
 * with the run session seeded into OperationState.
 *
 * @param {object} pGraph - the operation graph
 * @return {Promise<object>} the completed run manifest
 */
async function runOperation(pGraph)
{
	let tmpCreated = await request(`${UV_URL}/Operation`, 'POST', pGraph);
	if (tmpCreated.Status >= 400)
	{
		throw new Error(`UV /Operation failed: ${JSON.stringify(tmpCreated.Body)}`);
	}
	let tmpHash = (tmpCreated.Body && tmpCreated.Body.Hash) || pGraph.Hash;
	let tmpRun = await request(`${UV_URL}/Operation/${tmpHash}/Trigger`, 'POST',
		{ Parameters: { Session: GATE_SESSION }, TimeoutMs: 600000 });
	if (tmpRun.Status >= 400)
	{
		throw new Error(`UV /Trigger failed: ${JSON.stringify(tmpRun.Body)}`);
	}
	return tmpRun.Body || {};
}

// ── Assertions ───────────────────────────────────────────────────

function assert(pKey, pTitle, pExpected, pActual, pDetail)
{
	let tmpPassed = (pExpected === pActual);
	_Results.push({ Key: pKey, Title: pTitle, Expected: pExpected, Actual: pActual, Passed: tmpPassed, Detail: pDetail || '', Diagnostic: false });
	console.log(`  [${tmpPassed ? 'PASS' : 'FAIL'}] ${pKey}  ${pTitle} — expected ${pExpected}, got ${pActual}${pDetail ? `  (${pDetail})` : ''}`);
	return tmpPassed;
}

/**
 * Record a write-leg observation. Same comparison as `assert`, but it only
 * counts toward the exit code when STRICT_WRITE_AUTH is set.
 */
function observe(pKey, pTitle, pExpected, pActual, pDetail)
{
	let tmpPassed = (pExpected === pActual);
	_Results.push({ Key: pKey, Title: pTitle, Expected: pExpected, Actual: pActual, Passed: tmpPassed, Detail: pDetail || '', Diagnostic: !STRICT_WRITE_AUTH });
	let tmpTag = tmpPassed ? 'PASS' : (STRICT_WRITE_AUTH ? 'FAIL' : 'OPEN');
	console.log(`  [${tmpTag}] ${pKey}  ${pTitle} — expected ${pExpected}, got ${pActual}${pDetail ? `  (${pDetail})` : ''}`);
	return tmpPassed;
}

/**
 * Count rows that actually landed in the authorizing target, read back as the
 * owning session.
 *
 * Assertions about a write MUST come from here, never from the handler's own
 * `Written` figure: a write refused upstream still comes back through the
 * beacon as `X-Meadow-Upsert-Succeeded`, so the reported count is exactly the
 * number that cannot be trusted.
 *
 * @param {string} pGUIDPrefix - the GUID prefix identifying one write's rows
 * @return {Promise<number>} how many rows with that prefix exist
 */
async function countLandedRows(pGUIDPrefix)
{
	let tmpResult = await request(`${AUTH_API_URL}/1.0/${AUTH_TARGET_ENTITY}s/0/500`, 'GET',
		null, { cookie: `UserSession=${GATE_SESSION}` });
	let tmpRows = Array.isArray(tmpResult.Body) ? tmpResult.Body : [];
	let tmpGUIDKey = 'GUID' + AUTH_TARGET_ENTITY;
	return tmpRows.filter((pRow) => (String(pRow[tmpGUIDKey] || '').indexOf(pGUIDPrefix) === 0)).length;
}

async function main()
{
	console.log('datamapper-defect-probe: waiting for the stack to come up...');

	await waitFor('ultravisor', async () =>
	{
		let tmpResult = await request(`${UV_URL}/status`, 'GET');
		return (tmpResult.Status === 200);
	});
	await waitFor('session-gate', async () =>
	{
		let tmpResult = await request(`${GATE_URL}/__gate/health`, 'GET');
		return (tmpResult.Status === 200);
	});
	await waitFor('source databeacon', async () =>
	{
		let tmpResult = await request(`${SOURCE_BEACON_URL}/beacon/ultravisor/status`, 'GET');
		return (tmpResult.Status === 200);
	});
	await waitFor('remote databeacon', async () =>
	{
		let tmpResult = await request(`${REMOTE_BEACON_URL}/beacon/ultravisor/status`, 'GET');
		return (tmpResult.Status === 200);
	});
	await waitFor('authenticated meadow api', async () =>
	{
		let tmpResult = await request(`${AUTH_API_URL}/health`, 'GET');
		return (tmpResult.Status === 200);
	});
	await waitFor('all three beacons registered with ultravisor', async () =>
	{
		let tmpResult = await request(`${UV_URL}/Beacon`, 'GET');
		let tmpBeacons = Array.isArray(tmpResult.Body) ? tmpResult.Body : (tmpResult.Body && tmpResult.Body.Beacons) || [];
		let tmpNames = tmpBeacons.map((pB) => (pB.Name || pB.BeaconName));
		return [ SOURCE_BEACON_NAME, REMOTE_BEACON_NAME, MAPPER_BEACON_NAME ].every((pN) => tmpNames.indexOf(pN) > -1);
	});

	console.log('datamapper-defect-probe: wiring beacon connections...');

	await ensureConnection(SOURCE_BEACON_URL, SOURCE_CONNECTION_NAME, 'MySQL',
		{
			Server: MYSQL_HOST,
			Port: MYSQL_PORT,
			User: MYSQL_USER,
			Password: MYSQL_PASSWORD,
			Database: MYSQL_DATABASE
		},
		[ 'City', 'CityMirror' ]);

	await ensureConnection(REMOTE_BEACON_URL, REMOTE_CONNECTION_NAME, 'MeadowEndpoints',
		{
			ServerProtocol: 'http',
			ServerAddress: new URL(GATE_URL).hostname,
			ServerPort: new URL(GATE_URL).port,
			ServerEndpointPrefix: `1.0/${SOURCE_CONNECTION_HASH}/`,
			SchemaDocumentURL: `${GATE_URL}/schema/Extended-Schema.json`,
			SchemaDocumentTTLSeconds: 5,
			RequestTimeout: 60000
		},
		[ 'City' ]);

	await ensureConnection(REMOTE_BEACON_URL, AUTH_CONNECTION_NAME, 'MeadowEndpoints',
		{
			ServerProtocol: 'http',
			ServerAddress: new URL(AUTH_API_URL).hostname,
			ServerPort: new URL(AUTH_API_URL).port,
			ServerEndpointPrefix: '1.0/',
			SchemaDocumentURL: `${AUTH_API_URL}/schema/Extended-Schema.json`,
			SchemaDocumentTTLSeconds: 5,
			RequestTimeout: 60000
		},
		[ 'City', AUTH_TARGET_ENTITY ]);

	console.log('datamapper-defect-probe: running assertions...');

	// A — the INN filter, read straight off the MySQL-backed source beacon.
	// No MeadowEndpoints hop, so this is what the filter is supposed to mean.
	let tmpBaseline = await request(
		`${SOURCE_BEACON_URL}/1.0/${SOURCE_CONNECTION_HASH}/Citys/FilteredTo/FBL~IDCity~INN~${INN_KEYS}~FSF~IDCity~ASC~0/0/500`, 'GET');
	assert('A', 'INN filter read directly off the source beacon',
		INN_EXPECTED, Array.isArray(tmpBaseline.Body) ? tmpBaseline.Body.length : -1,
		'control for C');

	// B — an unfiltered pull through the remote-fronting beacon. The run
	// session has to survive mapper -> MeadowProxy -> MeadowEndpoints
	// provider -> gate for this to return anything at all.
	await request(`${GATE_URL}/__gate/requests`, 'DELETE');
	let tmpPullRun = await runOperation(pullOperation('lab-probe-pull-all', ''));
	let tmpPullOut = (tmpPullRun.TaskOutputs && tmpPullRun.TaskOutputs.pull) || {};
	assert('B', 'PullRecords through the remote-fronting beacon with a forwarded session',
		TOTAL_CITIES, (tmpPullOut.RecordCount === undefined) ? -1 : tmpPullOut.RecordCount,
		'control for D');

	// C — the same pull, with the INN list as the read locator.
	let tmpInnRun = await runOperation(pullOperation('lab-probe-pull-inn', `FBL~IDCity~INN~${INN_KEYS}`));
	let tmpInnOut = (tmpInnRun.TaskOutputs && tmpInnRun.TaskOutputs.pull) || {};
	assert('C', 'PullRecords with an INN list as the read locator',
		INN_EXPECTED, (tmpInnOut.RecordCount === undefined) ? -1 : tmpInnOut.RecordCount,
		'known-issues #2');

	// D — CloneStream over the same source. Same session, same beacon, same
	// rows; only the handler differs.
	await request(`${GATE_URL}/__gate/requests`, 'DELETE');
	let tmpCloneRun = await runOperation(cloneOperation('lab-probe-clone'));
	let tmpCloneOut = (tmpCloneRun.TaskOutputs && tmpCloneRun.TaskOutputs.clone) || {};
	assert('D', 'CloneStream over the row-authenticated source',
		TOTAL_CITIES, (tmpCloneOut.Written === undefined) ? -1 : tmpCloneOut.Written,
		`pulled ${tmpCloneOut.Pulled}, errors ${tmpCloneOut.Errors} — known-issues #1`);

	// ── The real authorizer ──────────────────────────────────────
	//
	// Everything above ran against session-gate, which SIMULATES row-level
	// auth. From here the upstream is a real meadow-endpoints API enforcing
	// through its own behavior-injection hooks, so what these say about a
	// session-forwarding fix transfers to a production API.

	// E — the read leg against real enforcement. Nothing about the data-mapper
	// changes here; only who decides which rows come back.
	let tmpAuthPullRun = await runOperation(pullOperation('lab-probe-auth-pull', '', AUTH_CONNECTION_HASH));
	let tmpAuthPullOut = (tmpAuthPullRun.TaskOutputs && tmpAuthPullRun.TaskOutputs.pull) || {};
	assert('E', 'PullRecords against a REAL row-level authorizer',
		TOTAL_CITIES, (tmpAuthPullOut.RecordCount === undefined) ? -1 : tmpAuthPullOut.RecordCount,
		'real enforcement, not the gate');

	// E2 — rig sanity. The same bulk write the data-mapper issues, sent by
	// hand: once carrying a session, once not. If these two don't differ, the
	// authorizer isn't actually gating writes and F/G would prove nothing.
	let tmpProbeRecord = [ { GUIDCityMirrorSecure: 'RIGCHECK_1', SourceIDCity: 1, CityName: 'RigCheck', StateCode: 'WA', Population: 1 } ];
	let tmpWriteWithSession = await request(
		`${REMOTE_BEACON_URL}/1.0/${AUTH_CONNECTION_HASH}/${AUTH_TARGET_ENTITY}/Upserts`, 'PUT', tmpProbeRecord,
		{ 'x-trusted-session': JSON.stringify({ SessionID: GATE_SESSION }) });
	assert('E2a', 'direct bulk write WITH a session lands a row',
		1, await countLandedRows('RIGCHECK_1'), `HTTP ${tmpWriteWithSession.Status}`);

	let tmpWriteNoSession = await request(
		`${REMOTE_BEACON_URL}/1.0/${AUTH_CONNECTION_HASH}/${AUTH_TARGET_ENTITY}/Upserts`, 'PUT',
		[ { GUIDCityMirrorSecure: 'RIGCHECK_2', SourceIDCity: 2, CityName: 'RigCheckAnon', StateCode: 'WA', Population: 2 } ]);
	let tmpAnonHeaders = (tmpWriteNoSession.Headers || {});
	assert('E2b', 'direct bulk write WITHOUT a session lands nothing',
		0, await countLandedRows('RIGCHECK_2'),
		`HTTP ${tmpWriteNoSession.Status}, beacon reported succeeded=${tmpAnonHeaders['x-meadow-upsert-succeeded']} errored=${tmpAnonHeaders['x-meadow-upsert-errored']}`);

	// F — CloneStream into the authorizing target. Read leg is known good
	// (E passed), so this isolates whether the WRITE leg carries the session.
	let tmpAuthCloneRun = await runOperation(cloneOperation('lab-probe-auth-clone',
		{
			SourceConnectionHash: AUTH_CONNECTION_HASH,
			BeaconName: REMOTE_BEACON_NAME,
			ConnectionHash: AUTH_CONNECTION_HASH,
			Entity: AUTH_TARGET_ENTITY,
			GUIDName: 'GUID' + AUTH_TARGET_ENTITY
		}));
	let tmpAuthCloneOut = (tmpAuthCloneRun.TaskOutputs && tmpAuthCloneRun.TaskOutputs.clone) || {};
	observe('F', 'CloneStream WRITING into a row-authenticated target lands rows',
		TOTAL_CITIES, await countLandedRows('LABCITY_'),
		`handler reported Written=${tmpAuthCloneOut.Written}, Errors=${tmpAuthCloneOut.Errors}`);

	// G — the same question for WriteRecords, the write half of every
	// Extraction pipeline. Literal records, so nothing but the write is in play.
	let tmpWriteRecords =
	[
		{ GUIDCityMirrorSecure: 'WRITEPROBE_1', SourceIDCity: 101, CityName: 'Olympia', StateCode: 'WA', Population: 55605 },
		{ GUIDCityMirrorSecure: 'WRITEPROBE_2', SourceIDCity: 102, CityName: 'Bend', StateCode: 'OR', Population: 102059 },
		{ GUIDCityMirrorSecure: 'WRITEPROBE_3', SourceIDCity: 103, CityName: 'Meridian', StateCode: 'ID', Population: 125963 }
	];
	let tmpWriteRun = await runOperation(writeOperation('lab-probe-auth-write', AUTH_CONNECTION_HASH, tmpWriteRecords));
	let tmpWriteOut = (tmpWriteRun.TaskOutputs && tmpWriteRun.TaskOutputs.write) || {};
	observe('G', 'WriteRecords into a row-authenticated target lands rows',
		tmpWriteRecords.length, await countLandedRows('WRITEPROBE_'),
		`handler reported Written=${tmpWriteOut.Written}, Errors=${tmpWriteOut.Errors}`);

	// Diagnostic: which of the clone's upstream reads carried the session.
	let tmpGateLog = await request(`${GATE_URL}/__gate/requests`, 'GET');
	let tmpCloneReads = ((tmpGateLog.Body && tmpGateLog.Body.Requests) || []).filter((pR) => (pR.Method === 'GET'));
	let tmpAuthorizedReads = tmpCloneReads.filter((pR) => pR.Authorized).length;
	console.log(`\n  gate log for the clone: ${tmpCloneReads.length} upstream read(s), ${tmpAuthorizedReads} carried the session`);
	for (let i = 0; i < Math.min(tmpCloneReads.length, 6); i++)
	{
		let tmpEntry = tmpCloneReads[i];
		console.log(`    ${tmpEntry.Authorized ? 'session' : ' ANON '}  ${tmpEntry.Path}`);
	}

	console.log('\n──────────────────────────────────────────────────────────────');
	let tmpFailed = _Results.filter((pR) => (!pR.Passed && !pR.Diagnostic));
	let tmpOpen = _Results.filter((pR) => (!pR.Passed && pR.Diagnostic));
	for (let i = 0; i < _Results.length; i++)
	{
		let tmpResult = _Results[i];
		let tmpTag = tmpResult.Passed ? 'PASS' : (tmpResult.Diagnostic ? 'OPEN' : 'FAIL');
		console.log(`  ${tmpTag}  ${tmpResult.Key}  ${tmpResult.Title}`);
	}
	console.log('──────────────────────────────────────────────────────────────');
	if (tmpOpen.length > 0)
	{
		console.log(`datamapper-defect-probe: ${tmpOpen.length} write-leg observation(s) OPEN (${tmpOpen.map((pR) => pR.Key).join(', ')}) — reported, not gating. Set STRICT_WRITE_AUTH=1 to make them decide the exit code.`);
	}
	if (tmpFailed.length === 0)
	{
		console.log('datamapper-defect-probe: GREEN — all gating assertions passed.');
		process.exit(0);
	}
	console.log(`datamapper-defect-probe: RED — ${tmpFailed.length} of ${_Results.length} assertion(s) failed: ${tmpFailed.map((pR) => pR.Key).join(', ')}`);
	process.exit(1);
}

main().catch((pError) =>
{
	console.error(`datamapper-defect-probe: harness error — ${pError.stack || pError.message}`);
	process.exit(2);
});
