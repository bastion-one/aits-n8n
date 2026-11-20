import type {
	ICredentialDataDecryptedObject,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
	IHttpRequestOptions,
	Icon,
} from 'n8n-workflow';

import { aitsServerUrl } from '../shared/serverUrl';

export class AitsApi implements ICredentialType {
	name = 'aitsApi';
	displayName = 'AITS API';
	icon: Icon = {
		light: 'file:../nodes/Aits/aits.svg',
		dark: 'file:../nodes/Aits/aits.dark.svg',
	};
	documentationUrl = 'https://github.com/bastion-one/aits-n8n#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'Server URL',
			name: 'serverUrl',
			type: 'string',
			default: '',
			required: true,
			placeholder: 'https://aits.example.com',
			description: 'Base URL of the AITS server as seen by n8n',
		},
		{
			displayName: 'Service Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description: 'Bearer service key issued by the selected AITS server',
		},
	];

	async authenticate(
		credentials: ICredentialDataDecryptedObject,
		request: IHttpRequestOptions,
	): Promise<IHttpRequestOptions> {
		const base = aitsServerUrl(credentials.serverUrl);
		const destination = new URL(request.url, base + '/');
		if (destination.origin !== new URL(base).origin) {
			throw new Error('The request must use the server in the selected AITS credential.');
		}
		const key = credentials.apiKey;
		if (typeof key !== 'string' || !key.trim()) throw new Error('Enter an AITS service key.');

		return {
			...request,
			url: destination.href,
			disableFollowRedirect: true,
			headers: { ...request.headers, Authorization: `Bearer ${key.trim()}` },
		};
	}

	test: ICredentialTestRequest = {
		request: {
			url: '={{ $credentials.serverUrl.trim().replace(/\\/+$/, "") + "/agents/" }}',
			qs: { limit: 1 },
			disableFollowRedirect: true,
			timeout: 10000,
		},
	};
}
