import { AitsFailure } from './failure';

export function aitsServerUrl(value: unknown): string {
	if (typeof value !== 'string') {
		throw new AitsFailure('Enter the AITS server URL.', 'configuration_error');
	}

	const normalized = value.trim();
	if (!URL.canParse(normalized)) {
		throw new AitsFailure('Enter a valid AITS server URL.', 'configuration_error');
	}
	const url = new URL(normalized);
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
		url.search || url.hash) {
		throw new AitsFailure(
			'Use an HTTP or HTTPS server URL without credentials, a query, or a fragment.',
			'configuration_error',
		);
	}
	return url.href.replace(/\/+$/, '');
}

export function aitsServiceKey(value: unknown): string {
	if (typeof value !== 'string' || !value.trim()) {
		throw new AitsFailure('Enter an AITS service key.', 'configuration_error');
	}
	return value.trim();
}
