import type { IDataObject } from 'n8n-workflow';

import { AitsFailure } from '../../shared/failure';

class TraceInputError extends AitsFailure {
	constructor(message: string) {
		super(message, 'invalid_input');
	}
}

export const CID = /^[a-f0-9]{64}$/i;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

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
	return value;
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

function modelCall(value: unknown, path: string): IDataObject {
	const dut = object(value, path);
	if (typeof dut.agent_uuid !== 'string' || !UUID.test(dut.agent_uuid)) {
		throw new TraceInputError(`${path}.agent_uuid must identify a registered AITS agent.`);
	}
	if (typeof dut.config_cid !== 'string' || !CID.test(dut.config_cid)) {
		throw new TraceInputError(`${path}.config_cid must be a 64-character hexadecimal AITS config CID.`);
	}
	if (typeof dut.input_context !== 'string' || typeof dut.agent_output !== 'string') {
		throw new TraceInputError(`${path} requires input_context and agent_output text or digest strings.`);
	}
	const result: IDataObject = {
		agent_uuid: dut.agent_uuid,
		config_cid: dut.config_cid,
		span_id: label(dut.span_id, `${path}.span_id`),
		input_context: dut.input_context,
		agent_output: dut.agent_output,
	};
	if (dut.business_object_keys !== undefined) {
		if (!Array.isArray(dut.business_object_keys)) {
			throw new TraceInputError(`${path}.business_object_keys must be an array of strings.`);
		}
		result.business_object_keys = dut.business_object_keys.map((key, index) =>
			label(key, `${path}.business_object_keys[${index}]`),
		);
	}
	return result;
}

export function parseTrace(value: unknown): { root: Event; steps: Step[] } {
	let input: unknown = value;
	if (typeof value === 'string') {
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
	let previousTime = Date.parse(root.occurred_at);
	const steps = trace.steps.map((value, index) => {
		const path = `Trace step ${index + 1}`;
		const fields = object(value, path);
		const step: Step = event(fields, path);
		const time = Date.parse(step.occurred_at);
		if (time < previousTime) throw new TraceInputError(`${path} occurs before its predecessor.`);
		previousTime = time;
		if (fields.dut !== undefined) step.dut = modelCall(fields.dut, `${path}.dut`);
		return step;
	});
	return { root, steps };
}
