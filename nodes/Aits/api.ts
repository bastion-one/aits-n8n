import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';

import { AitsFailure } from '../../shared/failure';
import { MAX_RESPONSE_BYTES, remainingBudget } from './limits';
import { CID } from './trace';

export type AitsRequest = (
	path: string,
	method?: 'GET' | 'POST',
	body?: IDataObject,
) => Promise<unknown>;

export function aitsRequest(
	context: IExecuteFunctions,
	baseUrl: string,
	requestTimeout: number,
	deadline: number,
	cancel: AbortSignal | undefined,
): AitsRequest {
	return async (path, method = 'GET', body) => {
		const remaining = remainingBudget(deadline);
		const timeout = Math.min(requestTimeout, remaining);
		const timer = AbortSignal.timeout(timeout);
		const abortSignal = cancel ? AbortSignal.any([cancel, timer]) : timer;
		if (cancel?.aborted) {
			throw new AitsFailure('The n8n execution was cancelled.', 'execution_cancelled', true);
		}
		const response = await context.helpers.httpRequestWithAuthentication
			.call(context, 'aitsApi', {
				url: baseUrl + path,
				method,
				body,
				json: true,
				timeout,
				abortSignal,
				maxResponseBodyBytes: MAX_RESPONSE_BYTES,
				disableFollowRedirect: true,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			})
			.catch((error: unknown) => {
				return { error };
			});
		if (cancel?.aborted) {
			throw new AitsFailure('The n8n execution was cancelled.', 'execution_cancelled', true);
		}
		if (timer.aborted) {
			remainingBudget(deadline);
			throw new AitsFailure('The AITS request timed out.', 'request_timeout', true);
		}
		if (!response || typeof response !== 'object') {
			throw new AitsFailure('AITS returned an unexpected response.', 'invalid_response');
		}
		if ('error' in response) {
			const error = response.error;
			if (error instanceof Error && 'code' in error && ['ECONNABORTED', 'ETIMEDOUT'].includes(String(error.code))) {
				remainingBudget(deadline);
				throw new AitsFailure('The AITS request timed out.', 'request_timeout', true);
			}
			throw new AitsFailure(
				'Could not reach AITS. Check the server URL, network, and TLS settings.',
				'transport_error',
				true,
			);
		}
		const status = response.statusCode;
		if (status >= 200 && status < 300) return response.body;
		if (status === 401 || status === 403) {
			throw new AitsFailure(
				`AITS returned HTTP ${status}. Check the service key and its permissions.`,
				'authentication_failed', false, status,
			);
		}
		const message = `AITS returned HTTP ${status}.`;
		if (status === 429) throw new AitsFailure(message, 'rate_limited', true, status);
		if (status === 408 || status === 425 || status >= 500) {
			throw new AitsFailure(message, 'service_unavailable', true, status);
		}
		if (status === 404 && method === 'GET') {
			throw new AitsFailure('The selected AITS ledger could not find that CID.', 'record_not_found', false, status);
		}
		throw new AitsFailure(message, 'request_rejected', false, status);
	};
}

export function responseObject(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new AitsFailure('AITS returned an unexpected response.', 'invalid_response');
	}
	return value as Record<string, unknown>;
}

export function responseCid(value: unknown): string {
	if (typeof value !== 'string' || !CID.test(value)) {
		throw new AitsFailure('AITS returned an invalid or missing record CID.', 'invalid_response');
	}
	return value;
}

export async function verifyRecord(request: AitsRequest, cid: string, result: IDataObject): Promise<void> {
	if (!CID.test(cid)) throw new AitsFailure('Enter a 64-character hexadecimal record CID.', 'invalid_input');
	const response = responseObject(await request(`/verify/${cid}/`));
	const returnedCid = responseCid(response.cid);
	if (typeof response.valid !== 'boolean' || returnedCid.toLowerCase() !== cid.toLowerCase()) {
		throw new AitsFailure('AITS returned an unexpected verification response.', 'invalid_response');
	}
	result.status = 'verified';
	result.cid = returnedCid;
	result.valid = response.valid;
	result.propertyViolated = typeof response.property_violated === 'string' ? response.property_violated : null;
	result.message = typeof response.message === 'string' ? response.message : null;
}

export async function requireVerifiedLineage(request: AitsRequest, result: IDataObject): Promise<void> {
	const verification: IDataObject = {};
	await verifyRecord(request, responseCid(result.lineageCid), verification);
	result.verified = verification.valid;
	if (!verification.valid) {
		throw new AitsFailure('AITS could not verify the recorded lineage.', 'integrity_failed');
	}
}
