#!/usr/bin/env node
'use strict';
/**
 * L3-C of EVENT-ROUTING-TEST-PLAN.md: live proof that a programmatically
 * triggered graph containing a value-input now runs through. Registers the
 * stock operation-library expression-calculator on the lab UV and triggers it
 * with Parameters seeding the input's OutputAddress (Operation.Expression).
 * Pre-fix the auto-resolve fired unroutable 'complete' and everything after
 * ec-input silently never ran.
 */
const libHttp = require('http');
const libFS = require('fs');
const UV = process.env.UV_BASE || 'http://localhost:54322';
function req(pMethod, pPath, pBody, pCookie)
{
	return new Promise((pResolve, pReject) =>
	{
		const tmpData = pBody ? JSON.stringify(pBody) : '';
		const tmpHeaders = { 'Content-Type': 'application/json' };
		if (tmpData) { tmpHeaders['Content-Length'] = Buffer.byteLength(tmpData); }
		if (pCookie) { tmpHeaders['Cookie'] = pCookie; }
		const u = new URL(UV + pPath);
		const r = libHttp.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: pMethod, headers: tmpHeaders }, (pRes) =>
		{
			let b = ''; pRes.on('data', (c) => { b += c; });
			pRes.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) { } pResolve({ status: pRes.statusCode, body: (j !== null) ? j : b, cookie: (pRes.headers['set-cookie'] || [])[0] || '' }); });
		});
		r.on('error', pReject);
		if (tmpData) { r.write(tmpData); }
		r.end();
	});
}
function sleep(pMs) { return new Promise((r) => setTimeout(r, pMs)); }
(async function ()
{
	const tmpAuth = await req('POST', '/1.0/Authenticate', { UserName: 'admin', Password: 'admin' });
	const tmpCookie = (tmpAuth.cookie || '').split(';')[0];
	const tmpDef = JSON.parse(libFS.readFileSync('/home/alex/dev/retold/modules/apps/ultravisor/operation-library/expression-calculator.json', 'utf8'));
	const tmpReg = await req('POST', '/Operation', tmpDef, tmpCookie);
	const tmpOpHash = (tmpReg.body && (tmpReg.body.Hash || (tmpReg.body.Operation && tmpReg.body.Operation.Hash))) || tmpDef.Hash;
	console.log('register expression-calculator:', tmpReg.status, 'opHash:', tmpOpHash);
	const tmpTrig = await req('POST', '/Operation/' + tmpOpHash + '/Trigger', { Parameters: { Expression: '6 * 7' }, Async: true, TimeoutMs: 60000 }, tmpCookie);
	const tmpRun = tmpTrig.body && (tmpTrig.body.RunHash || tmpTrig.body.Hash);
	console.log('trigger:', tmpTrig.status, 'run:', tmpRun);
	let tmpManifest = null;
	for (let w = 0; w < 60000; w += 2000)
	{
		await sleep(2000);
		const tmpRes = await req('GET', '/Manifest/' + tmpRun + '?inline=outputs', null, tmpCookie);
		const tmpM = (tmpRes.body && (tmpRes.body.Manifest || tmpRes.body)) || {};
		if (/^(complete|succeeded|failed|error|stalled|abandoned|waiting)$/i.test(String(tmpM.Status))) { tmpManifest = tmpM; break; }
	}
	if (!tmpManifest) { console.log('FAIL — no terminal status'); process.exit(1); }
	const tmpTO = tmpManifest.TaskOutputs || {};
	console.log('Status=' + tmpManifest.Status + '  nodes ran: ' + Object.keys(tmpTO).join(', '));
	console.log('ec-input.InputValue=' + JSON.stringify((tmpTO['ec-input'] || {}).InputValue) + '  ec-solve outputs=' + JSON.stringify(tmpTO['ec-solve'] || null).slice(0, 160));
	const tmpOk = /^complete$/i.test(String(tmpManifest.Status))
		&& ((tmpTO['ec-input'] || {}).InputValue === '6 * 7')
		&& ((tmpTO['ec-solve'] || {}).Result === '42')
		&& tmpTO['ec-write'] !== undefined;
	console.log(tmpOk ? 'PASS — full chain: value-input auto-resolve -> solver 42 -> format -> write, Status Complete' : 'FAIL — chain incomplete (Status=' + tmpManifest.Status + ')');
	process.exit(tmpOk ? 0 : 1);
})().catch((e) => { console.error('FAIL —', e.message); process.exit(2); });
