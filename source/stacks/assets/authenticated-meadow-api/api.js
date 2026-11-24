/**
 * Row-level-authenticated meadow-endpoints API — the real-authorizer upstream
 * for the ultravisor-lab "datamapper-remote-source" stack.
 *
 * `session-gate` proves a session was DELIVERED; this proves what an upstream
 * that actually enforces one does with it. Authorization lives in
 * meadow-endpoints' own behavior-injection hooks, the same seam a production
 * API scopes rows through, so a result here transfers:
 *
 *   Reads / Counts  scoped to the session's IDCustomer. No session → the query
 *                   is filtered to a customer that owns nothing, so the caller
 *                   gets an empty 200. Silent, exactly like the failure this
 *                   stack exists to catch — never a 401.
 *   Writes          refused with 403 when the request carries no session.
 *                   A write is not something to fail silently.
 *
 * Sessions arrive the way the meadow `MeadowEndpoints` provider sends them:
 * a `UserSession=<id>` cookie. A small orator middleware resolves that into
 * `pRequest.UserSession` (the job orator-session does in a real deployment)
 * and meadow-endpoints reads it from there.
 *
 * Also serves GET /schema/Extended-Schema.json — the extended-model document a
 * databeacon's MeadowEndpoints introspector fetches to build its endpoints.
 *
 * Environment:
 *   API_PORT        listen port (default 8397)
 *   MYSQL_HOST / MYSQL_PORT / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE
 *   API_SESSION     the session id that resolves to a real customer
 *   API_CUSTOMER    the IDCustomer that session owns (default 1)
 */
const libFS = require('fs');
const libPath = require('path');

const libFable = require('fable');
const libOrator = require('orator');
const libOratorServiceServerRestify = require('orator-serviceserver-restify');
const libMeadow = require('meadow');
const libMeadowConnectionMySQL = require('meadow-connection-mysql');
const libMeadowEndpoints = require('meadow-endpoints');

const API_PORT = parseInt(process.env.API_PORT, 10) || 8397;
const API_SESSION = process.env.API_SESSION || 'LAB-SESSION';
const API_CUSTOMER = parseInt(process.env.API_CUSTOMER, 10) || 1;

const SCHEMA_DOCUMENT_PATH = libPath.join(__dirname, 'Extended-Schema.json');
const SCHEMA_DOCUMENT = JSON.parse(libFS.readFileSync(SCHEMA_DOCUMENT_PATH, 'utf8'));

// Sessions the API recognizes. One is enough to tell "the caller's rows" from
// "nobody's rows", which is the only distinction these assertions turn on.
const SESSIONS = {};
// CustomerID (not IDCustomer) is the key meadow-endpoints itself reads when it
// stamps a new record's owning customer, so the name matters.
SESSIONS[API_SESSION] = { SessionID: API_SESSION, UserID: 42, CustomerID: API_CUSTOMER, UserRoleIndex: 5, LoggedIn: true };

const ANONYMOUS_SESSION = { SessionID: '0x0000', UserID: 0, CustomerID: 0, UserRoleIndex: 0, LoggedIn: false };

/**
 * Meadow type → the default value meadow stamps on a new record. Mirrors
 * retold-databeacon's dynamic schema builder so an entity served here behaves
 * the same as the same table served straight off a SQL connection.
 *
 * @param {string} pType - the meadow column type
 * @return {*} the default value for that column
 */
function defaultForType(pType)
{
	switch (pType)
	{
		case 'AutoIdentity':
			return 0;
		case 'AutoGUID':
		case 'CreateDate':
		case 'UpdateDate':
		case 'DeleteDate':
			return null;
		case 'CreateIDUser':
		case 'UpdateIDUser':
		case 'DeleteIDUser':
		case 'Deleted':
		case 'Integer':
		case 'Numeric':
			return 0;
		default:
			return '';
	}
}

/**
 * JSON-schema type for a meadow column type.
 *
 * @param {string} pType - the meadow column type
 * @return {string} a JSON-schema primitive name
 */
function jsonTypeForType(pType)
{
	switch (pType)
	{
		case 'AutoIdentity':
		case 'CreateIDUser':
		case 'UpdateIDUser':
		case 'DeleteIDUser':
		case 'Deleted':
		case 'Integer':
		case 'Numeric':
			return 'number';
		default:
			return 'string';
	}
}

/**
 * Build the meadow DAL inputs for one entity out of the extended-schema
 * document, so the document the databeacon introspects and the model this API
 * serves can never drift apart.
 *
 * @param {string} pEntity - the entity name (a key under Tables)
 * @return {{Schema: Array, JsonSchema: object, DefaultObject: object, DefaultIdentifier: string}}
 */
function buildEntityModel(pEntity)
{
	let tmpSchema = SCHEMA_DOCUMENT.Tables[pEntity].MeadowSchema.Schema;
	let tmpProperties = {};
	let tmpDefaultObject = {};
	let tmpDefaultIdentifier = 'ID' + pEntity;

	for (let i = 0; i < tmpSchema.length; i++)
	{
		let tmpColumn = tmpSchema[i];
		tmpProperties[tmpColumn.Column] = { type: jsonTypeForType(tmpColumn.Type) };
		tmpDefaultObject[tmpColumn.Column] = defaultForType(tmpColumn.Type);
		if (tmpColumn.Type === 'AutoIdentity')
		{
			tmpDefaultIdentifier = tmpColumn.Column;
		}
	}

	return {
		Schema: tmpSchema,
		JsonSchema: { title: pEntity, type: 'object', properties: tmpProperties },
		DefaultObject: tmpDefaultObject,
		DefaultIdentifier: tmpDefaultIdentifier
	};
}

/**
 * Resolve the session a request carries, from its `UserSession` cookie.
 * Unknown or absent cookie resolves to the anonymous session, which owns no
 * customer — the caller is not rejected at the door, it simply owns nothing.
 *
 * @param {object} pRequest - the inbound request
 * @return {object} a session object
 */
function resolveSession(pRequest)
{
	let tmpCookie = (pRequest.headers && pRequest.headers.cookie) || '';
	let tmpMatch = String(tmpCookie).match(/(?:^|;)\s*UserSession=([^;]+)/);
	if (tmpMatch && SESSIONS[tmpMatch[1]])
	{
		return SESSIONS[tmpMatch[1]];
	}
	return ANONYMOUS_SESSION;
}

/**
 * Install the row-level authorization behaviors on one entity's endpoints.
 *
 * The read-side behaviors are deliberately silent: an anonymous caller gets a
 * query scoped to customer 0, which owns no rows, so the response is an empty
 * 200. The write-side behaviors are deliberately loud.
 *
 * @param {object} pEndpoints - a meadow-endpoints instance
 * @param {object} pFable - the fable instance (for logging)
 * @return {void}
 */
function installRowAuthorization(pEndpoints, pFable)
{
	let fScopeQuery = function (pRequest, pRequestState, fCallback)
	{
		let tmpSession = pRequest.UserSession || ANONYMOUS_SESSION;
		let tmpCustomer = tmpSession.CustomerID || 0;
		pRequestState.Query.addFilter('IDCustomer', tmpCustomer);
		pFable.log.info(`RowAuth: ${pRequest.method} ${pRequest.url} scoped to IDCustomer ${tmpCustomer} (session ${tmpSession.SessionID}).`);
		return fCallback();
	};

	let fRequireSession = function (pRequest, pRequestState, fCallback)
	{
		let tmpSession = pRequest.UserSession || ANONYMOUS_SESSION;
		if (!tmpSession.CustomerID)
		{
			pFable.log.warn(`RowAuth: REFUSED ${pRequest.method} ${pRequest.url} — the request carries no session.`);
			return fCallback(this.ErrorHandler.getError('Row-level authorization: a write requires a session.', 403));
		}
		// The API owns the row's customer, not the caller. meadow-endpoints only
		// stamps IDCustomer when the record omits it, and a beacon in the middle
		// sends its own (zero) value — so an authorizing API has to overwrite it
		// or callers effectively pick their own scope.
		let tmpRecords = [ pRequestState.RecordToCreate, pRequestState.Record ];
		for (let i = 0; i < tmpRecords.length; i++)
		{
			if (tmpRecords[i] && typeof (tmpRecords[i]) === 'object')
			{
				tmpRecords[i].IDCustomer = tmpSession.CustomerID;
			}
		}
		pFable.log.info(`RowAuth: allowed ${pRequest.method} ${pRequest.url} for IDCustomer ${tmpSession.CustomerID}.`);
		return fCallback();
	};

	let tmpReadHooks = [ 'Reads-QueryConfiguration', 'Read-QueryConfiguration', 'Count-QueryConfiguration', 'ReadMax-QueryConfiguration', 'CountBy-QueryConfiguration' ];
	for (let i = 0; i < tmpReadHooks.length; i++)
	{
		pEndpoints.controller.BehaviorInjection.setBehavior(tmpReadHooks[i], fScopeQuery);
	}

	let tmpWriteHooks = [ 'Create-PreOperation', 'CreateBulk-PreOperation', 'Update-PreOperation', 'UpdateBulk-PreOperation', 'UpsertBulk-PreOperation', 'Delete-PreOperation' ];
	for (let i = 0; i < tmpWriteHooks.length; i++)
	{
		pEndpoints.controller.BehaviorInjection.setBehavior(tmpWriteHooks[i], fRequireSession);
	}
}

const _Fable = new libFable(
	{
		Product: 'AuthenticatedMeadowAPI',
		ProductVersion: '1.0.0',
		APIServerPort: API_PORT,
		MySQL:
		{
			Server: process.env.MYSQL_HOST || 'mysql',
			Port: parseInt(process.env.MYSQL_PORT, 10) || 3306,
			User: process.env.MYSQL_USER || 'root',
			Password: process.env.MYSQL_PASSWORD || '',
			Database: process.env.MYSQL_DATABASE || 'customerdb',
			ConnectionPoolLimit: 10
		},
		// Sessions ride in on a cookie and are resolved by the middleware below
		// into pRequest.UserSession, which is exactly where the 'Request' source
		// reads them from.
		MeadowEndpointsSessionDataSource: 'Request',
		MeadowEndpointsDefaultSessionObject: ANONYMOUS_SESSION,
		LogStreams: [ { streamtype: 'console', level: 'info' } ]
	});

_Fable.serviceManager.addServiceType('OratorServiceServer', libOratorServiceServerRestify);
_Fable.serviceManager.addServiceType('MeadowMySQLProvider', libMeadowConnectionMySQL);
_Fable.serviceManager.instantiateServiceProvider('MeadowMySQLProvider');

_Fable.MeadowMySQLProvider.connectAsync((pConnectError) =>
{
	if (pConnectError)
	{
		_Fable.log.error(`AuthenticatedMeadowAPI: MySQL connect failed — ${pConnectError.message}`);
		return process.exit(1);
	}

	let tmpOrator = new libOrator(_Fable, {});
	tmpOrator.initialize(() =>
	{
		let tmpServer = tmpOrator.serviceServer.server;

		tmpServer.use((pRequest, pResponse, fNext) =>
		{
			pRequest.UserSession = resolveSession(pRequest);
			return fNext();
		});

		tmpServer.get('/schema/Extended-Schema.json', (pRequest, pResponse, fNext) =>
		{
			pResponse.send(SCHEMA_DOCUMENT);
			return fNext();
		});

		tmpServer.get('/health', (pRequest, pResponse, fNext) =>
		{
			pResponse.send({ Ready: true, Entities: Object.keys(SCHEMA_DOCUMENT.Tables) });
			return fNext();
		});

		let tmpEntities = Object.keys(SCHEMA_DOCUMENT.Tables);
		for (let i = 0; i < tmpEntities.length; i++)
		{
			let tmpEntity = tmpEntities[i];
			let tmpModel = buildEntityModel(tmpEntity);
			let tmpMeadow = libMeadow.new(_Fable, tmpEntity)
				.setProvider('MySQL')
				.setSchema(tmpModel.Schema)
				.setJsonSchema(tmpModel.JsonSchema)
				.setDefaultIdentifier(tmpModel.DefaultIdentifier)
				.setDefault(tmpModel.DefaultObject);

			let tmpEndpoints = libMeadowEndpoints.new(tmpMeadow);
			installRowAuthorization(tmpEndpoints, _Fable);
			tmpEndpoints.connectRoutes(tmpOrator.serviceServer);
			_Fable.log.info(`AuthenticatedMeadowAPI: serving [${tmpEntity}] with row-level authorization.`);
		}

		tmpOrator.startService((pStartError) =>
		{
			if (pStartError)
			{
				_Fable.log.error(`AuthenticatedMeadowAPI: failed to start — ${pStartError.message}`);
				return process.exit(1);
			}
			_Fable.log.info(`AuthenticatedMeadowAPI: listening on ${API_PORT}; session [${API_SESSION}] owns IDCustomer ${API_CUSTOMER}.`);
		});
	});
});
