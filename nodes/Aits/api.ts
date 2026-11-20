import { NodeOperationError, type IDataObject, type IExecuteFunctions } from 'n8n-workflow';

import { CID } from './trace';

export type AitsRequest = (
	path: string,
	method?: 'GET' | 'POST',
	body?: IDataObject,
) => Promise<unknown>;

export function aitsRequest(context: IExecuteFunctions, baseUrl: string): AitsRequest {
	return async (path, method = 'GET', body) => {
		const response = await context.helpers.httpRequestWithAuthentication
			.call(context, 'aitsApi', {
				url: baseUrl + path,
				method,
				body,
				json: true,
				timeout: 10000,
				disableFollowRedirect: true,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			})
			.catch(() => {
				throw new NodeOperationError(
					context.getNode(),
					'Could not reach AITS. Check the server URL, network, and TLS settings.',
				);
			});
		const status = response.statusCode;
		if (status >= 200 && status < 300) return response.body;
		throw new NodeOperationError(context.getNode(), `AITS returned HTTP ${status}.`);
	};
}

export function responseObject(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('AITS returned an unexpected response.');
	}
	return value as Record<string, unknown>;
}

export function responseCid(value: unknown): string {
	if (typeof value !== 'string' || !CID.test(value)) {
		throw new Error('AITS returned an invalid or missing record CID.');
	}
	return value;
}
