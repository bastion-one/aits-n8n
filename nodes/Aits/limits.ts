import type { IDataObject, INodeProperties } from 'n8n-workflow';

import { AitsFailure } from '../../shared/failure';

export const MAX_TRACE_BYTES = 4 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const REQUEST_TIMEOUT_SECONDS = 10;
const EXECUTION_BUDGET_SECONDS = 60;
const TRACE_STEPS = 200;

export type ModelText = 'asProvided' | 'digest' | 'omit';

interface DeliveryOptions {
	requestTimeout: number;
	executionBudget: number;
	maxTraceSteps: number;
	modelText: ModelText;
	resultOnly: boolean;
}

export const deliveryOptions: INodeProperties = {
	displayName: 'Options',
	name: 'options',
	type: 'collection',
	placeholder: 'Add Option',
	default: {},
	options: [
		{
			displayName: 'Execution Budget (Seconds)',
			name: 'executionBudgetSeconds',
			type: 'number',
			typeOptions: { minValue: 1, maxValue: 240, numberPrecision: 0 },
			default: EXECUTION_BUDGET_SECONDS,
			description: 'Time budget shared by all HTTP requests and items in this node run',
		},
		{
			displayName: 'Maximum Trace Steps',
			name: 'maxTraceSteps',
			type: 'number',
			typeOptions: { minValue: 1, maxValue: 1000, numberPrecision: 0 },
			default: TRACE_STEPS,
			displayOptions: { show: { '/operation': ['recordExecution'] } },
			description: 'Maximum number of steps to accept in a trace before making any writes',
		},
		{
			displayName: 'Model Text',
			name: 'modelText',
			type: 'options',
			default: 'asProvided',
			displayOptions: { show: { '/operation': ['recordExecution'] } },
			options: [
				{ name: 'As Provided', value: 'asProvided' },
				{ name: 'Omit', value: 'omit' },
				{ name: 'SHA-256 Digest', value: 'digest' },
			],
			description: 'What to store in AITS for each model input and output',
		},
		{
			displayName: 'Request Timeout (Seconds)',
			name: 'requestTimeoutSeconds',
			type: 'number',
			typeOptions: { minValue: 1, maxValue: 30, numberPrecision: 0 },
			default: REQUEST_TIMEOUT_SECONDS,
			description: 'Maximum time to wait for one AITS request',
		},
		{
			displayName: 'Result Only',
			name: 'resultOnly',
			type: 'boolean',
			default: false,
			description: 'Whether to exclude original JSON and binary data from this node output',
		},
	],
};

function integerOption(value: unknown, label: string, fallback: number, maximum: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maximum) {
		throw new AitsFailure(`${label} must be a whole number from 1 to ${maximum}.`, 'configuration_error');
	}
	return value;
}

export function readDeliveryOptions(options: IDataObject): DeliveryOptions {
	const modelText = options.modelText ?? 'asProvided';
	if (modelText !== 'asProvided' && modelText !== 'digest' && modelText !== 'omit') {
		throw new AitsFailure('Choose a supported Model Text option.', 'configuration_error');
	}
	return {
		requestTimeout: 1000 * integerOption(options.requestTimeoutSeconds, 'Request Timeout', REQUEST_TIMEOUT_SECONDS, 30),
		executionBudget: 1000 * integerOption(options.executionBudgetSeconds, 'Execution Budget', EXECUTION_BUDGET_SECONDS, 240),
		maxTraceSteps: integerOption(options.maxTraceSteps, 'Maximum Trace Steps', TRACE_STEPS, 1000),
		modelText,
		resultOnly: options.resultOnly === true,
	};
}

export function remainingBudget(deadline: number): number {
	const remaining = Math.floor(deadline - performance.now());
	if (remaining < 1) {
		throw new AitsFailure('The AITS execution budget expired.', 'execution_budget_exceeded', true);
	}
	return remaining;
}
