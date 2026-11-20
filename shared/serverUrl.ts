import { UserError } from 'n8n-workflow';

export function aitsServerUrl(value: unknown): string {
	if (typeof value !== 'string') throw new UserError('Enter the AITS server URL.');

	const normalized = value.trim();
	if (!URL.canParse(normalized)) {
		throw new UserError('Enter a valid AITS server URL.');
	}
	const url = new URL(normalized);
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
		url.search || url.hash) {
		throw new UserError('Use an HTTP or HTTPS server URL without credentials, a query, or a fragment.');
	}
	return url.href.replace(/\/+$/, '');
}
