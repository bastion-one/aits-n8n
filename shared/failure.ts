export type FailureCode =
	| 'configuration_error'
	| 'invalid_input'
	| 'authentication_failed'
	| 'record_not_found'
	| 'request_rejected'
	| 'rate_limited'
	| 'service_unavailable'
	| 'transport_error'
	| 'request_timeout'
	| 'execution_budget_exceeded'
	| 'execution_cancelled'
	| 'invalid_response'
	| 'integrity_failed'
	| 'unexpected_error';

/** Carries a public diagnostic. Never put a response body or request options here. */
export class AitsFailure extends Error {
	constructor(
		message: string,
		readonly code: FailureCode,
		readonly retryable = false,
		readonly httpStatus?: number,
	) {
		super(message);
	}
}
