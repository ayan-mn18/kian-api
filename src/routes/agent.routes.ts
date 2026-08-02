import { Router } from 'express';
import { z } from 'zod';
import { supabase } from '../lib/supabase.js';
import { ApiError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { currentUser, requireAuth } from '../middleware/auth.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { agentAvailable, agentModel, runAgentTurn } from '../agent/agent.service.js';

export const agentRouter = Router();
agentRouter.use(requireAuth);

const chatSchema = z.object({
  message: z.string().min(1).max(4000),
  conversationId: z.string().uuid().optional(),
  deviceId: z.string().uuid().optional(),
});

const historyQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/** Whether the agent is wired up, so the client can fall back before it tries. */
agentRouter.get('/status', (_req, res) => {
  res.json({ available: agentAvailable(), model: agentModel() });
});

/**
 * POST /v1/agent/chat — one conversational turn, streamed.
 *
 * Server-sent events rather than a JSON response, because the whole point is
 * that the client can start speaking the first sentence while the rest is
 * still generating. Waiting for the full reply would cost roughly the length
 * of the reply in dead air.
 *
 * Event types:
 *   delta   { text }                    a chunk of the spoken reply
 *   effect  { effect }                  server state changed; refresh that slice
 *   done    { reply, conversationId }   turn finished
 *   error   { message }                 turn failed; reply holds something sayable
 */
agentRouter.post('/chat', validateBody(chatSchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const body = req.body as z.infer<typeof chatSchema>;

  if (!agentAvailable()) {
    throw new ApiError(
      503,
      'The agent is not configured — set ANTHROPIC_API_KEY on the API.',
      'agent_not_configured',
    );
  }

  res.status(200).set({
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    // Proxies that buffer will hold the whole stream until the turn ends,
    // which defeats the entire design.
    'x-accel-buffering': 'no',
  });
  res.flushHeaders();

  const send = (event: string, data: unknown) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // A client that navigates away mid-turn shouldn't leave the loop writing to
  // a dead socket. The turn itself is allowed to finish so its tool calls stay
  // consistent — only the writes are dropped.
  //
  // This has to listen on the response, not the request: `req` is a Readable
  // that emits 'close' as soon as its body has been consumed, which for a
  // buffered JSON POST is immediately. Watching `req` here silently suppressed
  // every delta and effect while still sending `done`, so replies arrived in
  // one lump and the task rail never refreshed.
  let aborted = false;
  res.on('close', () => {
    aborted = true;
  });

  try {
    const result = await runAgentTurn(
      {
        userId,
        message: body.message,
        conversationId: body.conversationId,
        deviceId: body.deviceId ?? null,
        requestId: req.requestId,
      },
      {
        onText: (delta) => {
          if (!aborted) send('delta', { text: delta });
        },
        onEffect: (effect) => {
          if (!aborted) send('effect', { effect });
        },
      },
    );

    send('done', result);
  } catch (err) {
    logger.error({ err, userId }, 'agent turn failed');
    send('error', {
      message: err instanceof ApiError ? err.message : 'The agent hit an error.',
      // Something the client can say out loud rather than going silent.
      reply: "Something went wrong on my end. Try that again?",
    });
  } finally {
    if (!res.writableEnded) res.end();
  }
});

/** GET /v1/agent/conversations — the most recent threads, newest first. */
agentRouter.get('/conversations', validateQuery(historyQuerySchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const q = res.locals.query as z.infer<typeof historyQuerySchema>;

  const { data, error } = await supabase
    .from('conversations')
    .select('id, title, created_at, updated_at')
    .eq('user_id', userId)
    .order('updated_at', { ascending: false })
    .limit(q.limit);

  if (error) throw new Error(`Failed to list conversations: ${error.message}`);
  res.json({ conversations: data ?? [] });
});

/**
 * GET /v1/agent/conversations/:id — the readable transcript.
 *
 * Tool plumbing is filtered out: a turn whose text is empty was a tool call,
 * and showing an empty bubble for it is worse than showing nothing.
 */
agentRouter.get('/conversations/:id', validateQuery(historyQuerySchema), async (req, res) => {
  const { id: userId } = currentUser(req);
  const q = res.locals.query as z.infer<typeof historyQuerySchema>;

  const { data: conversation, error: findError } = await supabase
    .from('conversations')
    .select('id, title, created_at, updated_at')
    .eq('id', req.params.id)
    .eq('user_id', userId)
    .maybeSingle();

  if (findError) throw new Error(`Failed to load conversation: ${findError.message}`);
  if (!conversation) throw ApiError.notFound('Conversation not found');

  const { data, error } = await supabase
    .from('agent_messages')
    .select('id, role, text, created_at')
    .eq('conversation_id', conversation.id)
    .order('id', { ascending: true })
    .limit(q.limit);

  if (error) throw new Error(`Failed to load messages: ${error.message}`);

  res.json({
    conversation,
    messages: (data ?? [])
      .filter((m) => m.text && m.text.trim().length > 0)
      .map((m) => ({ id: m.id, role: m.role, text: m.text, createdAt: m.created_at })),
  });
});

agentRouter.delete('/conversations/:id', async (req, res) => {
  const { id: userId } = currentUser(req);

  const { data, error } = await supabase
    .from('conversations')
    .delete()
    .eq('id', req.params.id)
    .eq('user_id', userId)
    .select('id')
    .maybeSingle();

  if (error) throw new Error(`Failed to delete conversation: ${error.message}`);
  if (!data) throw ApiError.notFound('Conversation not found');

  res.status(204).send();
});
