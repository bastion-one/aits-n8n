const assert = require('node:assert/strict');
const test = require('node:test');

const { Aits } = require('../dist/nodes/Aits/Aits.node.js');
const { AitsApi } = require('../dist/credentials/AitsApi.credentials.js');

const rootCid = 'a'.repeat(64);
const stepCid = 'b'.repeat(64);
const dutCid = 'c'.repeat(64);
const trace = {
	root: {
		actor_id: 'test',
		step_id: 'execution:1',
		transformation: 'fixture',
		occurred_at: '2026-01-01T12:00:00Z',
	},
	steps: [{
		actor_id: 'test',
		step_id: 'model-call',
		transformation: 'model_call',
		occurred_at: '2026-01-01T12:00:01Z',
		dut: {
			agent_uuid: '11111111-2222-4333-8111-222222222222',
			config_cid: 'd'.repeat(64),
			span_id: 'execution:1:1',
			input_context: 'synthetic prompt',
			agent_output: 'synthetic output',
		},
	}],
};

function execute(operation, parameter, send, {
	serverUrl = 'http://aits:8000/', apiKey = 'fixture-key', continueOnFail = false,
	recordingFailure = 'warn', verifyAfterRecording = false,
} = {}) {
	return new Aits().execute.call({
		getInputData: () => [{ json: { preserved: true } }],
		getNodeParameter: (name) => ({ operation, recordingFailure, verifyAfterRecording })[name] ?? parameter,
		getCredentials: async () => ({ serverUrl, apiKey }),
		getNode: () => new Aits().description,
		continueOnFail: () => continueOnFail,
		helpers: {
			httpRequestWithAuthentication: async (credential, options) => {
				assert.equal(credential, 'aitsApi');
				assert.equal(options.disableFollowRedirect, true);
				return send(options);
			},
		},
	});
}

test('record posts a stable, allowlisted trace and pairs the result with its input', async () => {
	const [[item]] = await execute('recordExecution', JSON.stringify({
		root: { ...trace.root, secret: 'ignored' },
		steps: trace.steps,
	}), ({ url, method, body }) => {
		assert.equal(method, 'POST');
		if (url === 'http://aits:8000/lineage/') {
			assert.deepEqual(body, trace.root);
			return { statusCode: 201, body: { cid: rootCid } };
		}
		assert.equal(url, `http://aits:8000/lineage/${rootCid}/nodes/`);
		assert.deepEqual(body, { ...trace.steps[0], prev: [rootCid] });
		return { statusCode: 201, body: { node: { cid: stepCid }, dut: { cid: dutCid } } };
	});
	assert.equal(item.json.preserved, true);
	assert.deepEqual(item.json.aits, {
		status: 'recorded', rootCid, stepCids: [stepCid], dutCids: [dutCid], lineageCid: stepCid,
	});
	assert.deepEqual(item.pairedItem, { item: 0 });
});

test('record preserves the input and confirmed CIDs after a partial write', async () => {
	const [[item]] = await execute('recordExecution', trace, ({ url }) => {
		if (url.endsWith('/lineage/')) return { statusCode: 201, body: { cid: rootCid } };
		return { statusCode: 503, body: { detail: 'private server data' } };
	});
	assert.equal(item.json.preserved, true);
	assert.deepEqual(item.json.aits, {
		status: 'error', rootCid, stepCids: [], dutCids: [],
		stage: 'lineage step 1 write', warning: 'AITS returned HTTP 503.',
		code: 'service_unavailable', retryable: true, httpStatus: 503,
	});
});

test('malformed trace fails before sending a write', async () => {
	const [[item]] = await execute('recordExecution', { ...trace, steps: [null] }, () => {
		assert.fail('Malformed input reached the server.');
	});
	assert.equal(item.json.aits.stage, 'trace validation');
	assert.equal(item.json.aits.status, 'error');
	assert.equal(item.json.aits.code, 'invalid_input');
	assert.equal(item.json.aits.retryable, false);
});

test('verify sends the CID to the selected hosted URL and preserves an invalid verdict', async () => {
	const [[item]] = await execute('verifyRecord', stepCid, ({ url, method }) => {
		assert.equal(method, 'GET');
		assert.equal(url, `https://example.com/aits/verify/${stepCid}/`);
		return { statusCode: 200, body: { cid: stepCid, valid: false, property_violated: 'temporal_order' } };
	}, { serverUrl: 'https://example.com/aits/' });
	assert.equal(item.json.aits.valid, false);
	assert.equal(item.json.aits.propertyViolated, 'temporal_order');
});

test('an unreachable recording endpoint returns a downstream warning', async () => {
	const [[item]] = await execute('recordExecution', trace, () => {
		throw new Error('sensitive low-level details');
	});
	assert.match(item.json.aits.warning, /^Could not reach AITS/);
	assert.equal(item.json.aits.code, 'transport_error');
	assert.equal(item.json.aits.retryable, true);
	assert.equal(item.json.preserved, true);
});

test('rate limits are retryable, authentication failures and missing CIDs are actionable', async () => {
	for (const [operation, value, statusCode, code, retryable] of [
		['recordExecution', trace, 429, 'rate_limited', true],
		['recordExecution', trace, 401, 'authentication_failed', false],
		['verifyRecord', stepCid, 404, 'record_not_found', false],
	]) {
		const [[item]] = await execute(operation, value, () => ({
			statusCode, body: { detail: 'never export server error bodies' },
		}), { continueOnFail: true });
		assert.equal(item.json.aits.code, code);
		assert.equal(item.json.aits.retryable, retryable);
		assert.equal(item.json.aits.httpStatus, statusCode);
		assert.doesNotMatch(item.json.aits.warning, /never export/);
	}
});

test('recording can fail the n8n node, or continue with a structured warning by default', async () => {
	const fail = () => ({ statusCode: 429 });
	await assert.rejects(
		execute('recordExecution', trace, fail, { recordingFailure: 'fail' }),
		{ name: 'NodeOperationError', message: 'AITS returned HTTP 429.' },
	);
	const [[item]] = await execute('recordExecution', trace, fail);
	assert.equal(item.json.aits.status, 'error');
});

test('a missing service key fails before requests and an unexpected response is visible', async () => {
	let requested = false;
	const [[missing]] = await execute('recordExecution', trace, () => { requested = true; }, { apiKey: '' });
	assert.equal(requested, false);
	assert.equal(missing.json.aits.code, 'configuration_error');
	const [[invalid]] = await execute('recordExecution', trace, () => ({ statusCode: 201, body: {} }));
	assert.equal(invalid.json.aits.code, 'invalid_response');
});

test('verified delivery survives a partial write and retries the exact same payload', async () => {
	let attempts = 0;
	const attemptedBodies = [];
	const send = ({ method, url, body }) => {
		if (method === 'GET') {
			assert.equal(url, `http://aits:8000/verify/${stepCid}/`);
			return { statusCode: 200, body: { cid: stepCid, valid: true } };
		}
		attemptedBodies.push(body);
		if (url.endsWith('/lineage/')) return { statusCode: 201, body: { cid: rootCid } };
		if (++attempts === 1) return { statusCode: 503 };
		return { statusCode: 201, body: { node: { cid: stepCid }, dut: { cid: dutCid } } };
	};
	const options = { verifyAfterRecording: true };
	const [[partial]] = await execute('recordExecution', trace, send, options);
	assert.equal(partial.json.aits.rootCid, rootCid);
	assert.equal(partial.json.aits.retryable, true);
	assert.equal(partial.json.aits.verified, undefined);
	const [[complete]] = await execute('recordExecution', trace, send, options);
	assert.equal(complete.json.aits.status, 'recorded');
	assert.equal(complete.json.aits.verified, true);
	assert.equal(complete.json.aits.lineageCid, stepCid);
	assert.deepEqual(attemptedBodies.slice(0, 2), attemptedBodies.slice(2));
});

test('a negative or unavailable verification never acknowledges a completed write', async () => {
	for (const [valid, statusCode, code, retryable] of [
		[false, 200, 'integrity_failed', false],
		[null, 503, 'service_unavailable', true],
	]) {
		const [[item]] = await execute('recordExecution', { ...trace, steps: [] }, ({ method }) => (
			method === 'GET'
				? { statusCode, body: { cid: rootCid, valid } }
				: { statusCode: 201, body: { cid: rootCid } }
		), { verifyAfterRecording: true });
		assert.equal(item.json.aits.status, 'error');
		assert.equal(item.json.aits.code, code);
		assert.equal(item.json.aits.retryable, retryable);
		assert.equal(item.json.aits.lineageCid, rootCid);
		assert.notEqual(item.json.aits.verified, true);
	}
});

test('credential attaches a bearer token only to the configured server', async () => {
	const credential = new AitsApi();
	const values = { serverUrl: 'https://example.com/aits/', apiKey: ' fixture-key ' };
	const request = await credential.authenticate(values, { url: 'agents/' });
	assert.equal(request.url, 'https://example.com/aits/agents/');
	assert.equal(request.headers.Authorization, 'Bearer fixture-key');
	await assert.rejects(
		credential.authenticate(values, { url: 'https://another.example/agents/' }),
		/selected AITS credential/,
	);
});
