import {
	type IDataObject,
	type IExecuteFunctions,
	type INodeExecutionData,
	type INodeType,
	type INodeTypeDescription,
	NodeConnectionTypes,
	NodeOperationError,
	UserError,
} from 'n8n-workflow';

import { aitsServerUrl } from '../../shared/serverUrl';
import { aitsRequest, responseCid, responseObject, type AitsRequest } from './api';
import { CID, parseTrace } from './trace';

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
				displayName: 'Record CID',
				name: 'recordCid',
				type: 'string',
				required: true,
				default: '',
				displayOptions: { show: { operation: ['verifyRecord'] } },
				description: '64-character hexadecimal content identifier to verify',
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const output: INodeExecutionData[] = [];
		for (const [itemIndex, item] of items.entries()) {
			const operation = this.getNodeParameter('operation', itemIndex);
			const result: IDataObject = {};
			let stage = 'connection';
			try {
				const credentials = await this.getCredentials('aitsApi', itemIndex);
				const request = aitsRequest(this, aitsServerUrl(credentials.serverUrl));
				if (operation === 'recordExecution') {
					stage = 'trace validation';
					const trace = parseTrace(this.getNodeParameter('executionTrace', itemIndex));
					await recordTrace(request, trace, result, (nextStage) => { stage = nextStage; });
					result.status = 'recorded';
				} else {
					stage = 'record verification';
					const cid = this.getNodeParameter('recordCid', itemIndex) as string;
					await verifyRecord(request, cid.trim(), result);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : 'The AITS operation failed.';
				if (operation !== 'recordExecution' && !this.continueOnFail()) {
					throw new NodeOperationError(this.getNode(), message, { itemIndex });
				}
				result.status = 'error';
				result.stage = stage;
				result.warning = message;
			}
			output.push({
				json: { ...item.json, aits: result },
				binary: item.binary,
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

async function verifyRecord(request: AitsRequest, cid: string, result: IDataObject): Promise<void> {
	if (!CID.test(cid)) throw new UserError('Enter a 64-character hexadecimal record CID.');
	const response = responseObject(await request(`/verify/${cid}/`));
	const returnedCid = responseCid(response.cid);
	if (typeof response.valid !== 'boolean' || returnedCid.toLowerCase() !== cid.toLowerCase()) {
		throw new UserError('AITS returned an unexpected verification response.');
	}
	result.status = 'verified';
	result.cid = returnedCid;
	result.valid = response.valid;
	result.propertyViolated = typeof response.property_violated === 'string' ? response.property_violated : null;
	result.message = typeof response.message === 'string' ? response.message : null;
}
