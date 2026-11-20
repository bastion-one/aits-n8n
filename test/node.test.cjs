const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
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
	recordingFailure = 'warn', verifyAfterRecording = false, options = {},
	items = [{ json: { preserved: true } }], cancel,
} = {}) {
	return new Aits().execute.call({
		getInputData: () => items,
		getNodeParameter: (name) => ({ operation, recordingFailure, verifyAfterRecording, options })[name] ?? parameter,
		getCredentials: async () => ({ serverUrl, apiKey }),
		getExecutionCancelSignal: () => cancel,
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

test('a batch preserves input order and pairing with only one HTTP request in flight per run', async () => {
	const items = Array.from({ length: 100 }, (_, index) => ({ json: { index } }));
	let inFlight = 0;
	let requests = 0;
	const [output] = await execute('recordExecution', trace, async ({ url, maxResponseBodyBytes, abortSignal }) => {
		assert.equal(++inFlight, 1);
		assert.equal(maxResponseBodyBytes, 8 * 1024 * 1024);
		assert.ok(abortSignal instanceof AbortSignal);
		requests++;
		await Promise.resolve();
		inFlight--;
		return url.endsWith('/lineage/')
			? { statusCode: 201, body: { cid: rootCid } }
			: { statusCode: 201, body: { node: { cid: stepCid }, dut: { cid: dutCid } } };
	}, { items });
	assert.equal(requests, 200);
	assert.deepEqual(output.map((item) => item.json.index), items.map((item) => item.json.index));
	assert.ok(output.every((item, index) => item.pairedItem.item === index && item.json.aits.status === 'recorded'));
});

test('the shared execution budget caps request timeouts and stops sending subsequent items', async (t) => {
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const items = [{ json: { index: 0 } }, { json: { index: 1 } }];
	const timeouts = [];
	const [[partial, skipped]] = await execute('recordExecution', trace, ({ timeout }) => {
		timeouts.push(timeout);
		if (timeouts.length === 1) {
			now = 750;
			return { statusCode: 201, body: { cid: rootCid } };
		}
		now = 1100;
		throw Object.assign(new Error('private transport detail'), { code: 'ETIMEDOUT' });
	}, { items, options: { executionBudgetSeconds: 1 } });
	assert.deepEqual(timeouts, [1000, 250]);
	assert.equal(partial.json.aits.code, 'execution_budget_exceeded');
	assert.equal(partial.json.aits.rootCid, rootCid);
	assert.equal(partial.json.aits.retryable, true);
	assert.equal(skipped.json.aits.code, 'execution_budget_exceeded');
	assert.equal(skipped.json.aits.stage, 'execution budget');
	assert.equal(skipped.json.index, 1);
});

test('a request timeout is retryable and n8n cancellation stops further requests', async () => {
	const [[timedOut]] = await execute('recordExecution', trace, ({ timeout }) => {
		assert.equal(timeout, 1000);
		throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
	}, { options: { requestTimeoutSeconds: 1 } });
	assert.equal(timedOut.json.aits.code, 'request_timeout');
	assert.equal(timedOut.json.aits.retryable, true);

	const controller = new AbortController();
	await assert.rejects(execute('recordExecution', trace, ({ abortSignal }) => {
		controller.abort();
		assert.equal(abortSignal.aborted, true);
		return { statusCode: 201, body: { cid: rootCid } };
	}, { cancel: controller.signal }), { name: 'NodeOperationError', message: 'The n8n execution was cancelled.' });
});

test('oversize, too-long and overly wide traces are rejected before a root write', async () => {
	const large = structuredClone(trace.steps[0]);
	large.dut.input_context = 'a'.repeat(900_000);
	large.dut.agent_output = 'b'.repeat(900_000);
	const inputs = [
		[{ ...trace, steps: [large, large, large] }, {}, /4 MiB/],
		[' '.repeat(4 * 1024 * 1024 + 1), {}, /4 MiB/],
		[{ ...trace, steps: [trace.steps[0], trace.steps[0]] }, { maxTraceSteps: 1 }, /1-step limit/],
		[{ ...trace, root: { ...trace.root, step_id: 'a'.repeat(2049) } }, {}, /2048 characters/],
	];
	for (const [input, options, warning] of inputs) {
		let requests = 0;
		const [[item]] = await execute('recordExecution', input, () => { requests++; }, { options });
		assert.equal(requests, 0);
		assert.equal(item.json.aits.code, 'invalid_input');
		assert.match(item.json.aits.warning, warning);
	}
});

test('model-text policies only send the digest or omission markers and result-only strips the source item', async () => {
	const source = structuredClone(trace);
	source.steps[0].dut.input_context = 'private model input';
	source.steps[0].dut.agent_output = 'private model output';
	source.steps[0].dut.secret = 'private extra field';
	const binary = { data: { data: 'dGVzdA==', mimeType: 'text/plain' } };
	const items = [{ json: { source }, binary }];
	for (const policy of ['digest', 'omit']) {
		const [[item]] = await execute('recordExecution', source, ({ url, body }) => {
			if (url.endsWith('/lineage/')) return { statusCode: 201, body: { cid: rootCid } };
			for (const field of ['input_context', 'agent_output']) {
				const hash = createHash('sha256').update(source.steps[0].dut[field]).digest('hex');
				assert.equal(body.dut[field], policy === 'digest' ? `sha256:${hash}` : '[omitted]');
			}
			assert.doesNotMatch(JSON.stringify(body), /private/);
			return { statusCode: 201, body: { node: { cid: stepCid }, dut: { cid: dutCid } } };
		}, { items, options: { modelText: policy, resultOnly: true } });
		assert.deepEqual(Object.keys(item.json), ['aits']);
		assert.equal(item.binary, undefined);
		assert.equal(item.json.aits.status, 'recorded');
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
