import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mapTrace } from './map-trace.mjs';

const env = process.env;
const providers = {
  ollama: {
    node: 'lmChatOllama',
    version: 1,
    credentialType: 'ollamaApi',
    model: env.OLLAMA_MODEL?.trim() || 'granite4.2:3b',
    credentialData: { baseUrl: env.OLLAMA_BASE_URL?.trim() || 'http://host.docker.internal:11434' },
  },
  anthropic: {
    node: 'lmChatAnthropic',
    version: 1.3,
    credentialType: 'anthropicApi',
    model: env.ANTHROPIC_MODEL?.trim() || 'claude-haiku-5-5',
    keyName: 'ANTHROPIC_API_KEY',
  },
  openai: {
    node: 'lmChatOpenAi',
    version: 1.3,
    credentialType: 'openAiApi',
    model: env.OPENAI_MODEL?.trim() || 'gpt-4.1-mini',
    keyName: 'OPENAI_API_KEY',
  },
};

const providerName = env.MODEL_PROVIDER?.trim().toLowerCase() || 'ollama';
if (!Object.hasOwn(providers, providerName)) {
  throw new Error('MODEL_PROVIDER must be ollama, anthropic, or openai.');
}
const provider = providers[providerName];
const modelKey = provider.keyName && env[provider.keyName]?.trim();
if (provider.keyName && !modelKey) throw new Error(`Set ${provider.keyName} for ${providerName}.`);

const serviceKey = env.AITS_SERVICE_KEY?.trim();
if (!serviceKey) throw new Error('Set AITS_SERVICE_KEY to the service key for the destination AITS server.');
const serverUrl = new URL(env.AITS_URL?.trim() || 'http://aits:8000');
if (!['http:', 'https:'].includes(serverUrl.protocol) || serverUrl.username || serverUrl.password ||
    serverUrl.pathname !== '/' || serverUrl.search || serverUrl.hash) {
  throw new Error('AITS_URL must be an HTTP or HTTPS server origin.');
}

const workflow = JSON.parse(readFileSync(new URL('workflow.json', import.meta.url), 'utf8'));
const node = (name) => workflow.nodes.find((entry) => entry.name === name);
const systemPrompt = node('Classify issue').parameters.messages.messageValues[0].message;
const modelOptions = providerName === 'ollama'
  ? { numCtx: 4096, numPredict: 160, ...(provider.model === 'granite4.2:3b' && { think: false }) }
  : {};
const id = () => randomBytes(8).toString('hex');
workflow.id = id();
workflow.name += ` (${providerName})`;

const response = await fetch(new URL('/agents/', serverUrl), {
  method: 'POST',
  headers: { Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    name: `n8n:${workflow.id}:issue-triage`,
    config: { system_prompt: systemPrompt, llm_config: { provider: providerName, model: provider.model, ...modelOptions } },
  }),
  redirect: 'error',
  signal: AbortSignal.timeout(10000),
});
if (!response.ok) throw new Error(`AITS agent registration returned HTTP ${response.status}.`);
const { uuid, active_config_cid: configCid } = await response.json();
if (typeof uuid !== 'string' || !/^[a-f0-9]{64}$/i.test(configCid)) {
  throw new Error('AITS returned an invalid agent or configuration.');
}
node('Check proposal').parameters.jsCode =
  `return (${mapTrace.toString()})(${JSON.stringify({ uuid, configCid })}, $, $input, $workflow, $execution);`;

const modelCredential = { id: id(), name: `Triage ${providerName} (${workflow.id})` };
const aitsCredential = { id: id(), name: `Triage AITS (${workflow.id})` };
Object.assign(node('Triage model'), {
  type: `@n8n/n8n-nodes-langchain.${provider.node}`,
  typeVersion: provider.version,
  parameters: {
    model: provider.keyName ? { __rl: true, mode: 'id', value: provider.model } : provider.model,
    options: modelOptions,
  },
  credentials: { [provider.credentialType]: modelCredential },
});
for (const name of ['Record Execution', 'Verify Record']) {
  node(name).credentials = { aitsApi: aitsCredential };
}

const credentials = [
  { ...modelCredential, type: provider.credentialType, data: provider.credentialData ?? { apiKey: modelKey } },
  { ...aitsCredential, type: 'aitsApi', data: { serverUrl: serverUrl.origin, apiKey: serviceKey } },
];
const temporaryDirectory = mkdtempSync(join(tmpdir(), 'aits-triage-'));
try {
  const importIntoN8n = (kind, entries) => {
    const path = join(temporaryDirectory, `${kind}.json`);
    writeFileSync(path, JSON.stringify(entries), { mode: 0o600 });
    // Pass the file path only. n8n encrypts imported credentials in its database.
    execFileSync('n8n', [`import:${kind}`, `--input=${path}`], { stdio: 'inherit' });
  };
  importIntoN8n('credentials', credentials);
  importIntoN8n('workflow', [workflow]);
} finally {
  rmSync(temporaryDirectory, { recursive: true, force: true });
}
console.log(`Imported "${workflow.name}" (${workflow.id}).`);
