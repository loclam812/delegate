#!/usr/bin/env node
// SubagentStop, PostToolUse(Agent) and PostToolUse(SendMessage) → lines in the delegation log.
// delegate-report.js merges the two by agent_id (origin from post_tool, metrics from either).
const fs = require('fs');
const path = require('path');
const lib = require('./delegate-lib');
const { parseTranscriptUsage, usageOf, claimedChecks, unbackedChecks, namedReports } = require('./delegate-transcript');

function common(p) {
  return {
    ts: new Date().toISOString(),
    project: lib.projectSlug(p.cwd || process.cwd()),
    session: p.session_id || null,
  };
}

function fromSubagentStop(p) {
  let usage = { model: null, tokens: null, tool_uses: null, duration_ms: null };
  let parseError = null;
  try {
    if (!p.agent_transcript_path) throw new Error('no agent_transcript_path');
    usage = parseTranscriptUsage(p.agent_transcript_path);
  } catch (e) {
    parseError = String(e.message || e);
  }
  const reply = typeof p.last_assistant_message === 'string' ? p.last_assistant_message : '';
  const claims = claimedChecks(`${reply}\n${parseError ? '' : namedReports(reply, usage.written)}`);
  return {
    ...common(p),
    agent_id: p.agent_id || null,
    origin: null,
    agent_type: p.agent_type || null,
    model: usage.model,
    tokens: usage.tokens,
    tool_uses: usage.tool_uses,
    duration_ms: usage.duration_ms,
    reply_chars: typeof p.last_assistant_message === 'string' ? p.last_assistant_message.length : null,
    review: lib.parseReviewLine(p.last_assistant_message),
    // Report only: a claim of a passed check with no matching command, to measure false alarms first.
    claims,
    unbacked: parseError ? null : unbackedChecks(claims, usage.commands),
    source: 'transcript',
    parse_error: parseError,
  };
}

function briefFields(prompt, cwd) {
  const found = lib.briefPathIn(prompt);
  if (!found) return { brief: null, reviews: null, retry_of: null };
  const brief = path.resolve(cwd || process.cwd(), found);
  try {
    return { brief, ...lib.briefLinks(fs.readFileSync(brief, 'utf8')) };
  } catch {
    // An unreadable brief must not cost the spawn its usage line.
    return { brief, reviews: null, retry_of: null };
  }
}

function fromPostTool(p) {
  const r = p.tool_response || {};
  const input = p.tool_input || {};
  const agentId = r.agentId || r.agent_id || null;
  if (!agentId) return null;
  const hasMetrics = typeof r.totalTokens === 'number';
  return {
    ...common(p),
    agent_id: agentId,
    origin: lib.originOf(input.description),
    agent_type: input.subagent_type || null,
    description: input.description || null,
    model: r.resolvedModel || input.model || null,
    tokens: hasMetrics ? usageOf(r.usage || {}) : null,
    tool_uses: hasMetrics ? (r.totalToolUseCount ?? null) : null,
    duration_ms: hasMetrics ? (r.totalDurationMs ?? null) : null,
    reply_chars: null,
    ...briefFields(input.prompt, p.cwd),
    source: 'post_tool',
    parse_error: null,
  };
}

// A SendMessage resumes an agent for another round under the same agent_id.
function fromSendMessage(p) {
  const to = (p.tool_input || {}).to;
  return to ? { ...common(p), agent_id: to, source: 'send_message' } : null;
}

const isSubagentStop = (p) => p.hook_event_name === 'SubagentStop' || (!p.tool_name && 'agent_transcript_path' in p);

const isHarnessInternal = (p) => isSubagentStop(p) && !p.agent_type
  && (!p.agent_transcript_path || !fs.existsSync(p.agent_transcript_path));

lib.runHook('delegate-log', (p) => {
  if (isHarnessInternal(p)) return null;
  let line;
  if (isSubagentStop(p)) line = fromSubagentStop(p);
  else line = p.tool_name === 'SendMessage' ? fromSendMessage(p) : fromPostTool(p);
  if (line) lib.appendJsonl(lib.logPath(), line);
  return null;
});
