import { createHash } from 'node:crypto';
import type { IDataObject } from 'n8n-workflow';

import { AitsFailure } from '../../shared/failure';
import { MAX_TRACE_BYTES, type ModelText } from './limits';

class TraceInputError extends AitsFailure {
	constructor(message: string) {
		super(message, 'invalid_input');
	}
}

export const CID = /^[a-f0-9]{64}$/i;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_LABEL_CHARACTERS = 2048;
const MAX_TEXT_CHARACTERS = 1_000_000;
const MAX_BUSINESS_KEYS = 1000;

interface Event extends IDataObject {
	actor_id: string;
	step_id: string;
	transformation: string;
	occurred_at: string;
}

interface Step extends Event {
	dut?: IDataObject;
}

function object(value: unknown, path: string): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TraceInputError(`${path} must be an object.`);
	}
	return value as Record<string, unknown>;
}

function label(value: unknown, path: string): string {
	if (typeof value !== 'string' || !value.trim()) {
		throw new TraceInputError(`${path} must be a non-empty string.`);
	}
	validateLength(value, path, MAX_LABEL_CHARACTERS);
	return value;
}

function validateLength(value: string, path: string, maximum: number): void {
	// JS length counts UTF-16 code units. The AITS API counts Unicode characters.
	if (value.length <= maximum) return;
	for (let index = 0, count = 0; index < value.length; count++) {
		if (count === maximum) {
			throw new TraceInputError(`${path} must be at most ${maximum} characters.`);
		}
		index += (value.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
	}
}

function event(value: Record<string, unknown>, path: string): Event {
	const occurredAt = label(value.occurred_at, `${path}.occurred_at`);
	if (!DATE.test(occurredAt) || !Number.isFinite(Date.parse(occurredAt))) {
		throw new TraceInputError(`${path}.occurred_at must be an ISO 8601 timestamp with a time zone.`);
	}
	return {
		actor_id: label(value.actor_id, `${path}.actor_id`),
		step_id: label(value.step_id, `${path}.step_id`),
		transformation: label(value.transformation, `${path}.transformation`),
		occurred_at: occurredAt,
	};
}

function modelText(value: unknown, path: string, policy: ModelText): string {
	if (typeof value !== 'string') throw new TraceInputError(`${path} must contain text or a digest string.`);
	if (policy === 'omit') return '[omitted]';
	validateLength(value, path, MAX_TEXT_CHARACTERS);
	if (policy === 'digest') return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
	return value;
}

function modelCall(value: unknown, path: string, policy: ModelText): IDataObject {
	const dut = object(value, path);
	if (typeof dut.agent_uuid !== 'string' || !UUID.test(dut.agent_uuid)) {
		throw new TraceInputError(`${path}.agent_uuid must identify a registered AITS agent.`);
	}
	if (typeof dut.config_cid !== 'string' || !CID.test(dut.config_cid)) {
		throw new TraceInputError(`${path}.config_cid must be a 64-character hexadecimal AITS config CID.`);
	}
	const result: IDataObject = {
		agent_uuid: dut.agent_uuid,
		config_cid: dut.config_cid,
		span_id: label(dut.span_id, `${path}.span_id`),
		input_context: modelText(dut.input_context, `${path}.input_context`, policy),
		agent_output: modelText(dut.agent_output, `${path}.agent_output`, policy),
	};
	if (dut.business_object_keys !== undefined) {
		if (!Array.isArray(dut.business_object_keys)) {
			throw new TraceInputError(`${path}.business_object_keys must be an array of strings.`);
		}
		if (dut.business_object_keys.length > MAX_BUSINESS_KEYS) {
			throw new TraceInputError(`${path}.business_object_keys must contain at most ${MAX_BUSINESS_KEYS} entries.`);
		}
		result.business_object_keys = dut.business_object_keys.map((key, index) =>
			label(key, `${path}.business_object_keys[${index}]`),
		);
	}
	return result;
}

function checkTraceSize(bytes: number): void {
	if (bytes > MAX_TRACE_BYTES) {
		throw new TraceInputError('Execution Trace must be no larger than 4 MiB of JSON.');
	}
}

export function parseTrace(value: unknown, maxSteps: number, policy: ModelText): { root: Event; steps: Step[] } {
	let input: unknown = value;
	if (typeof value === 'string') {
		checkTraceSize(Buffer.byteLength(value));
		try {
			input = JSON.parse(value);
		} catch {
			input = undefined;
		}
		if (input === undefined) throw new TraceInputError('Execution Trace must contain valid JSON.');
	}
	const trace = object(input, 'Trace');
	const root = event(object(trace.root, 'Trace root'), 'Trace root');
	if (!Array.isArray(trace.steps)) throw new TraceInputError('Trace steps must be an array.');
	if (trace.steps.length > maxSteps) throw new TraceInputError(`Trace exceeds the ${maxSteps}-step limit.`);
	let encodedBytes = Buffer.byteLength('{"root":,"steps":[]}') + Buffer.byteLength(JSON.stringify(root));
	let previousTime = Date.parse(root.occurred_at);
	const steps = trace.steps.map((value, index) => {
		const path = `Trace step ${index + 1}`;
		const fields = object(value, path);
		const step: Step = event(fields, path);
		const time = Date.parse(step.occurred_at);
		if (time < previousTime) throw new TraceInputError(`${path} occurs before its predecessor.`);
		previousTime = time;
		if (fields.dut !== undefined) step.dut = modelCall(fields.dut, `${path}.dut`, policy);
		encodedBytes += Buffer.byteLength(JSON.stringify(step)) + (index > 0 ? 1 : 0);
		checkTraceSize(encodedBytes);
		return step;
	});
	return { root, steps };
}
