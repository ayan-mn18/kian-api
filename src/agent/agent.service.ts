import Anthropic from '@anthropic-ai/sdk';
import { env } from '../config/env.js';
import { supabase } from '../lib/supabase.js';
import { logger } from '../lib/logger.js';
import { ApiError } from '../lib/errors.js';
import { recordEvent } from '../services/log.service.js';
import { ensureToday } from '../services/day.service.js';
import { KIAN_SYSTEM_PREFIX, renderSessionContext } from './system.prompt.js';
import { KIAN_TOOLS, runTool, type AgentEffect, type ToolContext } from './tools.js';

/**
 * The agent loop.
 *
 * Streams a reply from Claude, runs any tools it asks for, and feeds the
 * results back until it stops calling tools. Text is emitted the moment it
 * arrives rather than at the end of the turn — the client starts speaking the
 * first sentence while the second is still generating, which is where most of
 * the felt latency goes.
 */

/**
 * Haiku 4.5 rather than an Opus-tier model.
 *
 * This is a two-sentence spoken reply over seven small, sharply described
 * tools — a routing job, not a reasoning one. Opus was paying frontier prices
 * and frontier latency for it, and latency is the thing a voice agent is
 * actually judged on: every token here is on the critical path to audio.
 *
 * Two request-shape consequences, both load-bearing:
 *
 * - No `output_config.effort`. Haiku 4.5 rejects the parameter outright.
 * - No `thinking`. Haiku 4.5 only supports the fixed-budget form, and spending
 *   a thousand tokens deliberating before the first word is exactly the cost
 *   this change exists to remove.
 *
 * Raise ANTHROPIC_MODEL if tool selection starts slipping — but check those two
 * parameters against the target model first.
 */
const MODEL = env.ANTHROPIC_MODEL;

/** Enough for a spoken reply and a few tool calls, with room to spare. */
const MAX_TOKENS = 2048;

/** A conversational turn that needs more than this has gone wrong. */
const MAX_ITERATIONS = 6;

/** How much history to replay. Enough for continuity, short enough to stay fast. */
const HISTORY_LIMIT = 24;

let client: Anthropic | null = null;

/** True when the agent is configured. Routes use this to answer cleanly rather than 500. */
export function agentAvailable(): boolean {
  return Boolean(env.ANTHROPIC_API_KEY);
}

/** The model actually in use, so the status route can't drift from it. */
export function agentModel(): string {
  return MODEL;
}

function getClient(): Anthropic {
  if (!env.ANTHROPIC_API_KEY) {
    throw new ApiError(
      503,
      'The agent is not configured — ANTHROPIC_API_KEY is missing.',
      'agent_not_configured',
    );
  }
  client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  return client;
}

/* --------------------------------------------------------------- persistence */

interface StoredMessage {
  role: 'user' | 'assistant';
  content: Anthropic.ContentBlockParam[];
}

async function ensureConversation(userId: string, conversationId?: string): Promise<string> {
  if (conversationId) {
    const { data } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', conversationId)
      .eq('user_id', userId)
      .maybeSingle();
    if (data) return data.id;
    // A stale id from a client that outlived its conversation shouldn't be a
    // hard error — start a fresh one rather than making the user retry.
  }

  const { data, error } = await supabase
    .from('conversations')
    .insert({ user_id: userId })
    .select('id')
    .single();

  if (error || !data) throw new Error(`Failed to open a conversation: ${error?.message}`);
  return data.id;
}

async function loadHistory(conversationId: string): Promise<StoredMessage[]> {
  const { data, error } = await supabase
    .from('agent_messages')
    .select('role, content')
    .eq('conversation_id', conversationId)
    .order('id', { ascending: false })
    .limit(HISTORY_LIMIT);

  if (error) throw new Error(`Failed to load history: ${error.message}`);

  const rows = (data ?? []).reverse() as StoredMessage[];

  // The window is taken from the newest end, so the front can land mid-turn in
  // two ways that both make the request invalid: on an assistant turn (the API
  // requires the first message to be `user`), or on a tool_result whose
  // matching tool_use fell off the back. Drop from the front until the history
  // opens on a plain user message.
  while (rows.length > 0) {
    const first = rows[0]!;
    const isPlainUserTurn =
      first.role === 'user' &&
      Array.isArray(first.content) &&
      !first.content.some((b) => b.type === 'tool_result');
    if (isPlainUserTurn) break;
    rows.shift();
  }

  return rows;
}

async function persist(
  conversationId: string,
  userId: string,
  messages: { role: 'user' | 'assistant'; content: Anthropic.ContentBlockParam[]; text?: string }[],
): Promise<void> {
  if (messages.length === 0) return;

  const { error } = await supabase.from('agent_messages').insert(
    messages.map((m) => ({
      conversation_id: conversationId,
      user_id: userId,
      role: m.role,
      content: m.content,
      text: m.text ?? null,
    })),
  );

  if (error) logger.warn({ err: error, conversationId }, 'failed to persist agent messages');

  await supabase
    .from('conversations')
    .update({ updated_at: new Date().toISOString() })
    .eq('id', conversationId);
}

/* ------------------------------------------------------------------- context */

async function loadUserContext(userId: string) {
  // Resolves their timezone and rolls the list onto today before it is read,
  // so the prompt never describes yesterday's board as "today's list".
  const { day, timezone } = await ensureToday(userId);

  const [userResult, tasksResult, overlayResult] = await Promise.all([
    supabase.from('users').select('display_name').eq('id', userId).maybeSingle(),
    supabase
      .from('tasks')
      .select('title, completed')
      .eq('user_id', userId)
      .eq('list_day', day)
      .order('position', { ascending: true })
      .limit(50),
    supabase.from('overlay_settings').select('theme, position').eq('user_id', userId).maybeSingle(),
  ]);

  return {
    displayName: userResult.data?.display_name ?? null,
    tasks: (tasksResult.data ?? []) as { title: string; completed: boolean }[],
    theme: overlayResult.data?.theme ?? 'minimal',
    position: overlayResult.data?.position ?? 'top-right',
    timezone,
  };
}

/* ---------------------------------------------------------------------- loop */

export interface AgentEvents {
  /** Fired for every token of user-facing text, as it arrives. */
  onText: (delta: string) => void;
  /** Fired when a tool changed server state, so the client can refresh that slice. */
  onEffect: (effect: AgentEffect) => void;
}

export interface AgentTurnInput {
  userId: string;
  message: string;
  conversationId?: string;
  deviceId?: string | null;
  requestId?: string;
}

export interface AgentTurnResult {
  conversationId: string;
  reply: string;
  effects: AgentEffect[];
}

/** Concatenates the text blocks of a finished message into a spoken reply. */
function textOf(content: Anthropic.ContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
}

export async function runAgentTurn(
  input: AgentTurnInput,
  events: AgentEvents,
): Promise<AgentTurnResult> {
  const anthropic = getClient();
  const conversationId = await ensureConversation(input.userId, input.conversationId);

  const [history, context] = await Promise.all([
    loadHistory(conversationId),
    loadUserContext(input.userId),
  ]);

  const toolContext: ToolContext = {
    userId: input.userId,
    deviceId: input.deviceId ?? null,
    requestId: input.requestId,
  };

  const messages: Anthropic.MessageParam[] = [
    ...history,
    { role: 'user', content: [{ type: 'text', text: input.message }] },
  ];

  // Everything from this turn, written in one batch once the turn settles.
  const toPersist: {
    role: 'user' | 'assistant';
    content: Anthropic.ContentBlockParam[];
    text?: string;
  }[] = [{ role: 'user', content: [{ type: 'text', text: input.message }], text: input.message }];

  const effects = new Set<AgentEffect>();
  let reply = '';

  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
    const stream = anthropic.messages.stream({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      system: [
        // Frozen across every user and every request — the cache breakpoint
        // sits here so the identity is never re-billed.
        { type: 'text', text: KIAN_SYSTEM_PREFIX, cache_control: { type: 'ephemeral' } },
        // Volatile: their name, list, theme, clock. Deliberately after the
        // breakpoint so a changed task list can't invalidate the prefix.
        { type: 'text', text: renderSessionContext(context) },
      ],
      tools: KIAN_TOOLS,
      messages,
    });

    // Emit text the instant it arrives. This is what lets the client start
    // speaking sentence one while sentence two is still being generated.
    stream.on('text', (delta) => events.onText(delta));

    const message = await stream.finalMessage();

    messages.push({ role: 'assistant', content: message.content });
    toPersist.push({
      role: 'assistant',
      content: message.content as Anthropic.ContentBlockParam[],
      text: textOf(message.content),
    });

    const spoken = textOf(message.content);
    if (spoken) reply = reply ? `${reply} ${spoken}` : spoken;

    if (message.stop_reason === 'refusal') {
      reply ||= "I can't help with that one.";
      break;
    }

    const toolUses = message.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
    );

    if (toolUses.length === 0) break;

    // Parallel calls have to come back as one user message — splitting them
    // across several trains the model out of batching.
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const use of toolUses) {
      const outcome = await runTool(
        use.name,
        (use.input ?? {}) as Record<string, unknown>,
        toolContext,
      );
      if (outcome.effect) {
        effects.add(outcome.effect);
        events.onEffect(outcome.effect);
      }
      results.push({ type: 'tool_result', tool_use_id: use.id, content: outcome.result });
    }

    messages.push({ role: 'user', content: results });
    toPersist.push({ role: 'user', content: results });
  }

  if (!reply) reply = 'Sorry, I lost that one. Say it again?';

  await persist(conversationId, input.userId, toPersist);

  await recordEvent({
    userId: input.userId,
    event: 'agent.turn',
    source: 'voice',
    requestId: input.requestId,
    context: { conversationId, effects: [...effects] },
  });

  return { conversationId, reply, effects: [...effects] };
}
