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

function execute(operation, parameter, send, { serverUrl = 'http://aits:8000/', continueOnFail = false } = {}) {
	return new Aits().execute.call({
		getInputData: () => [{ json: { preserved: true } }],
		getNodeParameter: (name) => name === 'operation' ? operation : parameter,
		getCredentials: async () => ({ serverUrl }),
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
	});
});

test('malformed trace fails before sending a write', async () => {
	const [[item]] = await execute('recordExecution', { ...trace, steps: [null] }, () => {
		assert.fail('Malformed input reached the server.');
	});
	assert.equal(item.json.aits.stage, 'trace validation');
	assert.equal(item.json.aits.status, 'error');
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
	assert.equal(item.json.preserved, true);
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
