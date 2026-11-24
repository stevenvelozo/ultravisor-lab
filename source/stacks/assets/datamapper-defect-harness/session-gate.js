/**
 * Session-gated recording proxy — the row-level-auth stand-in for the
 * "datamapper-remote-source" lab stack.
 *
 * Sits between a retold-databeacon holding a `MeadowEndpoints`-typed
 * connection and the meadow REST API that connection fronts. It models the
 * one property of the real upstream (a Headlight-style API) that the lab's
 * plain databeacons do not have: reads are row-level authenticated, so a
 * request arriving WITHOUT the caller's session sees none of the caller's
 * rows.
 *
 *   request carries the expected session  -> proxied upstream verbatim
 *   request carries no session            -> 200 with an empty result set
 *                                            ([] for reads, {"Count":0} for
 *                                            counts) — the silent-empty
 *                                            failure mode, not a 401
 *
 * Every proxied request is recorded so a probe can prove WHICH hop dropped
 * the session rather than inferring it from a row count.
 *
 * Routes served by the gate itself (never forwarded):
 *   GET    /__gate/requests   the recorded request log
 *   DELETE /__gate/requests   clear the log
 *   GET    /__gate/health     liveness
 *   GET    /schema/*          the extended-schema document the databeacon's
 *                             MeadowEndpoints introspector fetches
 *
 * Environment:
 *   GATE_PORT       listen port (default 8390)
 *   TARGET_HOST     upstream host
 *   TARGET_PORT     upstream port (default 8389)
 *   GATE_SESSION    the session id that unlocks the upstream
 *   SESSION_COOKIE  cookie name carrying the session (default UserSession)
 */
const libHTTP = require('http');
const libFS = require('fs');
const libPath = require('path');

const GATE_PORT = parseInt(process.env.GATE_PORT, 10) || 8390;
const TARGET_HOST = process.env.TARGET_HOST || '127.0.0.1';
const TARGET_PORT = parseInt(process.env.TARGET_PORT, 10) || 8389;
const GATE_SESSION = process.env.GATE_SESSION || 'LAB-SESSION';
const SESSION_COOKIE = process.env.SESSION_COOKIE || 'UserSession';

const SCHEMA_DOCUMENT = libFS.readFileSync(libPath.join(__dirname, 'Extended-Schema.json'), 'utf8');

// Bounded so a long clone can't grow the log without limit; the probe only
// ever reads the tail of a single run.
const MAX_RECORDED = 500;
let _Recorded = [];

/**
 * Pull the gate session out of an inbound request, if it carries one.
 *
 * Two carriers, because two different hops present identity: the meadow
 * `MeadowEndpoints` provider sends a cookie, and retold-databeacon's
 * MeadowProxy sends `x-trusted-session` when a mesh caller forwarded one.
 *
 * @param {object} pHeaders - the inbound request headers
 * @return {string} the session id found, or '' when the request is anonymous
 */
function readSession(pHeaders)
{
	let tmpCookie = pHeaders['cookie'] || '';
	let tmpMatch = String(tmpCookie).match(new RegExp('(?:^|;)\\s*' + SESSION_COOKIE + '=([^;]+)'));
	if (tmpMatch)
	{
		return tmpMatch[1];
	}
	let tmpTrusted = pHeaders['x-trusted-session'];
	if (tmpTrusted)
	{
		try
		{
			let tmpParsed = JSON.parse(tmpTrusted);
			if (tmpParsed && typeof (tmpParsed.SessionID) === 'string')
			{
				return tmpParsed.SessionID;
			}
		}
		catch (pError)
		{
			return String(tmpTrusted);
		}
	}
	return '';
}

/**
 * The empty-but-successful body an unauthenticated read gets back. Count
 * routes answer with a Count envelope; everything else with an empty array.
 *
 * @param {string} pPath - the request path
 * @return {string} a JSON body
 */
function emptyBodyFor(pPath)
{
	return (pPath.indexOf('/Count') > -1) ? '{"Count":0}' : '[]';
}

function sendJSON(pResponse, pStatus, pBody)
{
	let tmpBody = (typeof (pBody) === 'string') ? pBody : JSON.stringify(pBody);
	pResponse.writeHead(pStatus, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(tmpBody) });
	pResponse.end(tmpBody);
}

const _Server = libHTTP.createServer((pRequest, pResponse) =>
{
	let tmpPath = pRequest.url || '/';

	if (tmpPath.startsWith('/__gate/health'))
	{
		return sendJSON(pResponse, 200, { Ready: true, Target: `${TARGET_HOST}:${TARGET_PORT}` });
	}
	if (tmpPath.startsWith('/__gate/requests'))
	{
		if (pRequest.method === 'DELETE')
		{
			_Recorded = [];
			return sendJSON(pResponse, 200, { Cleared: true });
		}
		return sendJSON(pResponse, 200, { Requests: _Recorded });
	}
	if (tmpPath.startsWith('/schema/'))
	{
		return sendJSON(pResponse, 200, SCHEMA_DOCUMENT);
	}

	let tmpSession = readSession(pRequest.headers);
	let tmpAuthorized = (tmpSession === GATE_SESSION);

	if (_Recorded.length < MAX_RECORDED)
	{
		_Recorded.push(
			{
				Method: pRequest.method,
				Path: tmpPath,
				Session: tmpSession,
				Authorized: tmpAuthorized,
				At: new Date().toISOString()
			});
	}

	let tmpChunks = [];
	pRequest.on('data', (pChunk) => { tmpChunks.push(pChunk); });
	pRequest.on('end', () =>
	{
		let tmpBody = Buffer.concat(tmpChunks);

		if (!tmpAuthorized && (pRequest.method === 'GET' || pRequest.method === 'HEAD'))
		{
			return sendJSON(pResponse, 200, emptyBodyFor(tmpPath));
		}

		let tmpHeaders = Object.assign({}, pRequest.headers);
		delete tmpHeaders['host'];
		delete tmpHeaders['content-length'];
		if (tmpBody.length > 0)
		{
			tmpHeaders['content-length'] = tmpBody.length;
		}

		let tmpProxied = libHTTP.request(
			{
				hostname: TARGET_HOST,
				port: TARGET_PORT,
				path: tmpPath,
				method: pRequest.method,
				headers: tmpHeaders
			},
			(pUpstream) =>
			{
				pResponse.writeHead(pUpstream.statusCode, pUpstream.headers);
				pUpstream.pipe(pResponse);
			});

		tmpProxied.on('error', (pError) =>
		{
			return sendJSON(pResponse, 502, { Error: `session-gate: upstream failed — ${pError.message}` });
		});

		if (tmpBody.length > 0)
		{
			tmpProxied.write(tmpBody);
		}
		tmpProxied.end();
	});
});

_Server.listen(GATE_PORT, '0.0.0.0', () =>
{
	console.log(`session-gate: listening on ${GATE_PORT}, fronting ${TARGET_HOST}:${TARGET_PORT}, unlocking on ${SESSION_COOKIE}=${GATE_SESSION}`);
});
