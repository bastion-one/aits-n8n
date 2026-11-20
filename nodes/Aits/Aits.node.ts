import {
	type IDataObject,
	type IExecuteFunctions,
	type INodeExecutionData,
	type INodeType,
	type INodeTypeDescription,
	NodeConnectionTypes,
	NodeOperationError,
} from 'n8n-workflow';

import { AitsFailure } from '../../shared/failure';
import { aitsServerUrl, aitsServiceKey } from '../../shared/serverUrl';
import {
	aitsRequest, requireVerifiedLineage, responseCid, responseObject, verifyRecord, type AitsRequest,
} from './api';
import { deliveryOptions, readDeliveryOptions, remainingBudget } from './limits';
import { parseTrace } from './trace';

export class Aits implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'AITS',
		name: 'aits',
		icon: { light: 'file:aits.svg', dark: 'file:aits.dark.svg' },
		usableAsTool: true,
		group: ['output'],
		version: 1,
		description: 'Record and verify execution lineage in AITS',
		subtitle: '={{ $parameter.operation }}',
		defaults: { name: 'AITS' },
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'aitsApi', required: true }],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Record Execution',
						value: 'recordExecution',
						action: 'Record an execution',
						description: 'Write an execution trace to the ledger',
					},
					{
						name: 'Verify Record',
						value: 'verifyRecord',
						action: 'Verify a record',
						description: 'Check an existing ledger record by CID',
					},
				],
				default: 'recordExecution',
			},
			{
				displayName: 'Execution Trace',
				name: 'executionTrace',
				type: 'json',
				required: true,
				default: '={{ JSON.stringify($json.trace) }}',
				displayOptions: { show: { operation: ['recordExecution'] } },
				description: 'Mapped execution trace with a root event and ordered lineage steps',
			},
			{
				displayName: 'Recording Failure',
				name: 'recordingFailure',
				type: 'options',
				noDataExpression: true,
				default: 'warn',
				displayOptions: { show: { operation: ['recordExecution'] } },
				options: [
					{ name: 'Continue With Warning', value: 'warn' },
					{ name: 'Fail the Node', value: 'fail' },
				],
				description: 'Whether to return a warning with the input item or use the node error settings',
			},
			{
				displayName: 'Verify After Recording',
				name: 'verifyAfterRecording',
				type: 'boolean',
				default: false,
				displayOptions: { show: { operation: ['recordExecution'] } },
				description: 'Whether to verify the final lineage CID before reporting the trace as recorded',
			},
			{
				displayName: 'Record CID',
				name: 'recordCid',
				type: 'string',
				required: true,
				default: '',
				displayOptions: { show: { operation: ['verifyRecord'] } },
				description: '64-character hexadecimal content identifier to verify',
			},
			deliveryOptions,
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const output: INodeExecutionData[] = [];
		if (items.length === 0) return [output];
		const options = readDeliveryOptions(this.getNodeParameter('options', 0, {}) as IDataObject);
		const deadline = performance.now() + options.executionBudget;
		const cancel = this.getExecutionCancelSignal();
		for (const [itemIndex, item] of items.entries()) {
			const operation = this.getNodeParameter('operation', itemIndex);
			const record = operation === 'recordExecution';
			const failRecording = record && this.getNodeParameter('recordingFailure', itemIndex, 'warn') === 'fail';
			const result: IDataObject = {};
			let stage = 'execution budget';
			try {
				remainingBudget(deadline);
				stage = 'connection';
				const credentials = await this.getCredentials('aitsApi', itemIndex);
				aitsServiceKey(credentials.apiKey);
				const request = aitsRequest(
					this, aitsServerUrl(credentials.serverUrl), options.requestTimeout, deadline, cancel,
				);
				if (record) {
					stage = 'trace validation';
					const trace = parseTrace(
						this.getNodeParameter('executionTrace', itemIndex), options.maxTraceSteps, options.modelText,
					);
					await recordTrace(request, trace, result, (nextStage) => { stage = nextStage; });
					if (this.getNodeParameter('verifyAfterRecording', itemIndex, false)) {
						stage = 'record verification';
						await requireVerifiedLineage(request, result);
					}
					result.status = 'recorded';
				} else {
					stage = 'record verification';
					const cid = this.getNodeParameter('recordCid', itemIndex) as string;
					await verifyRecord(request, cid.trim(), result);
				}
			} catch (error) {
				const failure = error instanceof AitsFailure
					? error
					: stage === 'connection'
						? new AitsFailure('Check the selected AITS credential.', 'configuration_error')
						: new AitsFailure('The AITS operation failed.', 'unexpected_error');
				if (cancel?.aborted || failRecording || (!record && !this.continueOnFail())) {
					throw new NodeOperationError(this.getNode(), failure.message, {
						itemIndex,
						description: `AITS ${stage} (${failure.code})`,
					});
				}
				result.status = 'error';
				result.stage = stage;
				result.warning = failure.message;
				result.code = failure.code;
				result.retryable = failure.retryable;
				if (failure.httpStatus !== undefined) result.httpStatus = failure.httpStatus;
			}
			output.push({
				json: options.resultOnly ? { aits: result } : { ...item.json, aits: result },
				binary: options.resultOnly ? undefined : item.binary,
				pairedItem: { item: itemIndex },
			});
		}
		return [output];
	}
}

async function recordTrace(
	request: AitsRequest,
	trace: ReturnType<typeof parseTrace>,
	result: IDataObject,
	setStage: (stage: string) => void,
): Promise<void> {
	setStage('root write');
	const root = responseObject(await request('/lineage/', 'POST', trace.root));
	const rootCid = responseCid(root.cid);
	result.rootCid = rootCid;

	const stepCids: string[] = [];
	const dutCids: string[] = [];
	result.stepCids = stepCids;
	result.dutCids = dutCids;
	let previous = rootCid;
	for (const [index, step] of trace.steps.entries()) {
		setStage(`lineage step ${index + 1} write`);
		const response = responseObject(await request(`/lineage/${rootCid}/nodes/`, 'POST', {
			...step,
			prev: [previous],
		}));
		previous = responseCid(responseObject(response.node).cid);
		stepCids.push(previous);
		if (step.dut) dutCids.push(responseCid(responseObject(response.dut).cid));
	}
	result.lineageCid = previous;
}
