export function mapTrace(agent, $, $input, $workflow, $execution) {
  const issue = $('Prepare issue').first().json;
  const result = $input.first().json;
  const output = typeof result.text === 'string' ? result.text : JSON.stringify(result);

  let proposal;
  try {
    const json = output.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
    proposal = JSON.parse(json);
  } catch {
    // Preserve malformed output in the trace and send the proposal to review.
  }
  const hasReproduction = /\bReproduction:\s*\S/i.test(issue.body);
  const allowed = proposal?.label === 'bug' && hasReproduction;
  const decision = allowed ? 'allow' : 'review';
  const reason = allowed ? 'reproduction_present'
    : proposal === undefined ? 'invalid_json' : 'needs_maintainer_review';

  const executionKey = `n8n:${$workflow.id}:${$execution.id}`;
  const completedAt = new Date().toISOString();
  const event = (step_id, transformation, occurred_at) => ({
    actor_id: 'n8n', step_id, transformation, occurred_at,
  });
  return [{ json: {
    issueKey: issue.issueKey,
    decision,
    reason,
    trace: {
      root: event(executionKey, 'workflow_execution:issue-triage', issue.preparedAt),
      steps: [
        event('prepare-issue', 'prepare_issue', issue.preparedAt),
        {
          ...event('triage-model', 'chat_model_response', completedAt),
          dut: {
            agent_uuid: agent.uuid,
            config_cid: agent.configCid,
            span_id: `${executionKey}:triage-model`,
            input_context: issue.prompt,
            agent_output: output,
            business_object_keys: [issue.issueKey],
          },
        },
        event('check-proposal', `policy-v1:${decision}:${reason}`, completedAt),
      ],
    },
  } }];
}
