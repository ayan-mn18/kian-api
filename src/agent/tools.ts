import type Anthropic from '@anthropic-ai/sdk';
import { supabase } from '../lib/supabase.js';
import { logger } from '../lib/logger.js';
import { recordEvent } from '../services/log.service.js';
import { flushRender, scheduleRender } from '../services/render.queue.js';
import { ensureToday } from '../services/day.service.js';
import { OVERLAY_THEMES } from '../routes/overlay.routes.js';

/**
 * The agent's hands.
 *
 * These call the database directly rather than looping back through HTTP. The
 * route handlers already own request shaping and auth; re-entering them from
 * here would mean minting a token to talk to ourselves for no benefit.
 *
 * Every mutation goes in stamped as `voice`, so history can tell a task the
 * user spoke from one they typed.
 */

const POSITIONS = ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center'] as const;

const TASK_COLUMNS = 'id, title, notes, completed, completed_at, position, due_date, created_at';

export interface TaskRow {
  id: string;
  title: string;
  completed: boolean;
  position: number;
}

/** Everything a tool call needs to know about who it is acting for. */
export interface ToolContext {
  userId: string;
  deviceId: string | null;
  requestId?: string;
}

/**
 * What a tool changed, so the client can refresh the right slice of its state
 * rather than reloading everything after every turn.
 */
export type AgentEffect = 'tasks' | 'overlay' | 'wallpaper';

export interface ToolOutcome {
  /** Fed back to the model as the tool result. */
  result: string;
  effect?: AgentEffect;
}

/* ------------------------------------------------------------------ schemas */

export const KIAN_TOOLS: Anthropic.Tool[] = [
  {
    name: 'create_task',
    description:
      "Add a task to today's list. Use for anything the user says they need to do — " +
      '"add X", "remind me to X", "I need to X". Pass the task as a short title with ' +
      'the command verb stripped: "remind me to call the bank" becomes "Call the bank". ' +
      'Call it once per task when the user names several in one breath.',
    input_schema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'The task itself, capitalised, no leading command verb. Max 280 chars.',
        },
      },
      required: ['title'],
    },
  },
  {
    name: 'set_task_completed',
    description:
      'Tick a task off, or put it back. Use when the user says they finished, completed, ' +
      'or is done with something, or when they want to reopen something they ticked by ' +
      'mistake. Match loosely — the words the user says rarely match the task title exactly.',
    input_schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Words from the task to match against. Partial is fine.',
        },
        completed: {
          type: 'boolean',
          description: 'true to tick it off, false to reopen it. Defaults to true.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'delete_task',
    description:
      "Remove a task from the list entirely. This is not the same as completing it — only " +
      'use it when the user wants the task gone: "delete", "remove", "drop", "cancel", ' +
      '"never mind that one". If several tasks match, this returns them instead of guessing.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words from the task to match against.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'rename_task',
    description:
      'Change the wording of an existing task, keeping its position and completion state. ' +
      'Use when the user corrects or rephrases something already on the list.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words from the current title to match against.' },
        title: { type: 'string', description: 'The new title.' },
      },
      required: ['query', 'title'],
    },
  },
  {
    name: 'list_tasks',
    description:
      "Re-read today's list from the database. You already have the list in your context, " +
      'so only call this if you have changed several tasks this turn and need to confirm ' +
      'the final state before reporting back.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'set_overlay',
    description:
      'Change how the overlay looks on the wallpaper. Use for theme changes ("make it look ' +
      'like a terminal", "switch to sticky notes"), moving it around the screen, or toggling ' +
      'the progress bar, date, and quote. Only pass the fields the user actually asked to change.',
    input_schema: {
      type: 'object',
      properties: {
        theme: { type: 'string', enum: [...OVERLAY_THEMES], description: 'Overlay theme.' },
        position: { type: 'string', enum: [...POSITIONS], description: 'Where it sits on screen.' },
        showProgress: { type: 'boolean', description: 'Show the progress bar.' },
        showDate: { type: 'boolean', description: "Show today's date." },
        showQuote: { type: 'boolean', description: 'Show the quote line.' },
        maxTasks: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'How many tasks fit on the wallpaper before it truncates.',
        },
      },
    },
  },
  {
    name: 'render_wallpaper',
    description:
      'Composite a fresh wallpaper right now and wait for it. Task and theme changes already ' +
      'trigger this automatically, so only call it when the user explicitly asks — "re-render", ' +
      '"refresh my wallpaper", "update it now".',
    input_schema: { type: 'object', properties: {} },
  },
];

/* ------------------------------------------------------------------ matching */

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'my', 'to', 'for', 'of', 'and', 'that', 'this', 'it',
  'task', 'one', 'about', 'with', 'on', 'in', 'off',
]);

function significantWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w));
}

/**
 * Scores how well a spoken phrase matches a task title.
 *
 * Speech-to-text drops small words and users paraphrase their own tasks, so an
 * exact match is the exception. Substring containment wins outright; otherwise
 * this falls back to the share of meaningful words that overlap.
 */
function score(query: string, title: string): number {
  const q = query.toLowerCase().trim();
  const t = title.toLowerCase();

  if (t === q) return 1;
  if (t.includes(q) || q.includes(t)) return 0.9;

  const queryWords = significantWords(query);
  if (queryWords.length === 0) return 0;

  const titleWords = new Set(significantWords(title));
  const hits = queryWords.filter((w) => titleWords.has(w)).length;

  return hits / queryWords.length;
}

const MATCH_FLOOR = 0.5;

interface MatchResult {
  hit?: TaskRow;
  /** Populated when the query was too vague to resolve to one task. */
  ambiguous?: TaskRow[];
}

/**
 * Finds the one task a query refers to.
 *
 * A clear winner is taken. Near-ties are handed back so the model can ask which
 * one the user meant rather than silently deleting the wrong thing.
 */
function matchTask(tasks: TaskRow[], query: string, openOnly = false): MatchResult {
  const pool = openOnly ? tasks.filter((t) => !t.completed) : tasks;

  const scored = pool
    .map((task) => ({ task, value: score(query, task.title) }))
    .filter((s) => s.value >= MATCH_FLOOR)
    .sort((a, b) => b.value - a.value);

  if (scored.length === 0) return {};
  if (scored.length === 1) return { hit: scored[0]!.task };

  const [best, runnerUp] = scored;
  // A decisive lead means we act; a near-tie means we ask.
  if (best!.value - runnerUp!.value >= 0.25) return { hit: best!.task };

  return { ambiguous: scored.slice(0, 3).map((s) => s.task) };
}

/** Today's list only — the agent acts on the same rows the user is looking at. */
async function loadTasks(userId: string): Promise<TaskRow[]> {
  const { day } = await ensureToday(userId);

  const { data, error } = await supabase
    .from('tasks')
    .select('id, title, completed, position')
    .eq('user_id', userId)
    .eq('list_day', day)
    .order('position', { ascending: true })
    .order('created_at', { ascending: true })
    .limit(100);

  if (error) throw new Error(`Failed to load tasks: ${error.message}`);
  return (data ?? []) as TaskRow[];
}

function describe(tasks: TaskRow[]): string {
  if (tasks.length === 0) return 'The list is empty.';
  const open = tasks.filter((t) => !t.completed);
  const done = tasks.filter((t) => t.completed);
  return [
    `${done.length} of ${tasks.length} done.`,
    open.length ? `Open: ${open.map((t) => t.title).join(', ')}.` : 'Nothing open.',
    done.length ? `Done: ${done.map((t) => t.title).join(', ')}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/* ----------------------------------------------------------------- execution */

async function createTask(ctx: ToolContext, title: string): Promise<ToolOutcome> {
  const clean = title.trim().slice(0, 280);
  if (!clean) return { result: 'Rejected: the title was empty.' };

  const { day } = await ensureToday(ctx.userId);

  const { data: last } = await supabase
    .from('tasks')
    .select('position')
    .eq('user_id', ctx.userId)
    .eq('list_day', day)
    .order('position', { ascending: false })
    .limit(1)
    .maybeSingle();

  const { data, error } = await supabase
    .from('tasks')
    .insert({
      user_id: ctx.userId,
      title: clean,
      list_day: day,
      position: (last?.position ?? -1) + 1,
      origin_source: 'voice',
      origin_device_id: ctx.deviceId,
    })
    .select(TASK_COLUMNS)
    .single();

  if (error || !data) return { result: `Failed to add it: ${error?.message ?? 'unknown error'}` };

  await recordEvent({
    userId: ctx.userId,
    event: 'task.created',
    source: 'voice',
    requestId: ctx.requestId,
    context: { taskId: data.id, via: 'agent' },
  });

  scheduleRender({
    userId: ctx.userId,
    trigger: 'task.created',
    label: data.title,
    source: 'voice',
    deviceId: ctx.deviceId,
  });

  return { result: `Added "${data.title}".`, effect: 'tasks' };
}

async function setTaskCompleted(
  ctx: ToolContext,
  query: string,
  completed: boolean,
): Promise<ToolOutcome> {
  const tasks = await loadTasks(ctx.userId);
  // Reopening has to search the done pile, so only completion filters to open.
  const { hit, ambiguous } = matchTask(tasks, query, completed);

  if (ambiguous) {
    return { result: `Several match "${query}": ${ambiguous.map((t) => t.title).join(', ')}. Ask which one.` };
  }
  if (!hit) {
    return {
      result: `No ${completed ? 'open ' : ''}task matches "${query}". Current list — ${describe(tasks)}`,
    };
  }
  if (hit.completed === completed) {
    return { result: `"${hit.title}" was already ${completed ? 'done' : 'open'}. Nothing changed.` };
  }

  const { error } = await supabase
    .from('tasks')
    .update({
      completed,
      completed_at: completed ? new Date().toISOString() : null,
      origin_source: 'voice',
      origin_device_id: ctx.deviceId,
    })
    .eq('id', hit.id)
    .eq('user_id', ctx.userId);

  if (error) return { result: `Failed to update it: ${error.message}` };

  await recordEvent({
    userId: ctx.userId,
    event: completed ? 'task.completed' : 'task.reopened',
    source: 'voice',
    requestId: ctx.requestId,
    context: { taskId: hit.id, via: 'agent' },
  });

  scheduleRender({
    userId: ctx.userId,
    trigger: completed ? 'task.completed' : 'task.reopened',
    label: hit.title,
    source: 'voice',
    deviceId: ctx.deviceId,
  });

  const remaining = tasks.filter((t) => !t.completed && t.id !== hit.id).length;

  return {
    result: completed
      ? `Ticked off "${hit.title}". ${remaining} still open.`
      : `Reopened "${hit.title}".`,
    effect: 'tasks',
  };
}

async function deleteTask(ctx: ToolContext, query: string): Promise<ToolOutcome> {
  const tasks = await loadTasks(ctx.userId);
  const { hit, ambiguous } = matchTask(tasks, query);

  if (ambiguous) {
    return { result: `Several match "${query}": ${ambiguous.map((t) => t.title).join(', ')}. Ask which one before deleting.` };
  }
  if (!hit) return { result: `Nothing on the list matches "${query}". ${describe(tasks)}` };

  // Stamp provenance before the row goes: the AFTER DELETE trigger reads origin
  // off OLD, and without this the history would credit whoever last touched it.
  await supabase
    .from('tasks')
    .update({ origin_source: 'voice', origin_device_id: ctx.deviceId })
    .eq('id', hit.id)
    .eq('user_id', ctx.userId);

  const { error } = await supabase
    .from('tasks')
    .delete()
    .eq('id', hit.id)
    .eq('user_id', ctx.userId);

  if (error) return { result: `Failed to remove it: ${error.message}` };

  await recordEvent({
    userId: ctx.userId,
    event: 'task.deleted',
    source: 'voice',
    requestId: ctx.requestId,
    context: { taskId: hit.id, via: 'agent' },
  });

  scheduleRender({
    userId: ctx.userId,
    trigger: 'task.deleted',
    label: hit.title,
    source: 'voice',
    deviceId: ctx.deviceId,
  });

  return { result: `Removed "${hit.title}".`, effect: 'tasks' };
}

async function renameTask(ctx: ToolContext, query: string, title: string): Promise<ToolOutcome> {
  const clean = title.trim().slice(0, 280);
  if (!clean) return { result: 'Rejected: the new title was empty.' };

  const tasks = await loadTasks(ctx.userId);
  const { hit, ambiguous } = matchTask(tasks, query);

  if (ambiguous) {
    return { result: `Several match "${query}": ${ambiguous.map((t) => t.title).join(', ')}. Ask which one.` };
  }
  if (!hit) return { result: `Nothing matches "${query}". ${describe(tasks)}` };

  const { error } = await supabase
    .from('tasks')
    .update({ title: clean, origin_source: 'voice', origin_device_id: ctx.deviceId })
    .eq('id', hit.id)
    .eq('user_id', ctx.userId);

  if (error) return { result: `Failed to rename it: ${error.message}` };

  scheduleRender({
    userId: ctx.userId,
    trigger: 'task.updated',
    label: clean,
    source: 'voice',
    deviceId: ctx.deviceId,
  });

  return { result: `Renamed "${hit.title}" to "${clean}".`, effect: 'tasks' };
}

async function setOverlay(
  ctx: ToolContext,
  input: Record<string, unknown>,
): Promise<ToolOutcome> {
  const patch: Record<string, unknown> = {};
  if (typeof input.theme === 'string') patch.theme = input.theme;
  if (typeof input.position === 'string') patch.position = input.position;
  if (typeof input.showProgress === 'boolean') patch.show_progress = input.showProgress;
  if (typeof input.showDate === 'boolean') patch.show_date = input.showDate;
  if (typeof input.showQuote === 'boolean') patch.show_quote = input.showQuote;
  if (typeof input.maxTasks === 'number') patch.max_tasks = input.maxTasks;

  if (Object.keys(patch).length === 0) {
    return { result: 'Nothing to change — no settings were passed.' };
  }

  const { data, error } = await supabase
    .from('overlay_settings')
    .upsert({ user_id: ctx.userId, ...patch }, { onConflict: 'user_id' })
    .select('theme, position, show_progress, show_date, show_quote, max_tasks')
    .single();

  if (error) return { result: `Failed to change the overlay: ${error.message}` };

  scheduleRender({
    userId: ctx.userId,
    trigger: 'settings.changed',
    label: data.theme,
    source: 'voice',
    deviceId: ctx.deviceId,
  });

  return {
    result: `Overlay is now theme "${data.theme}", positioned ${data.position}. The wallpaper is re-rendering.`,
    effect: 'overlay',
  };
}

async function renderWallpaper(ctx: ToolContext): Promise<ToolOutcome> {
  const render = await flushRender({ userId: ctx.userId, trigger: 'manual', source: 'voice' });
  if (!render) return { result: 'No wallpaper is active, so there was nothing to render.' };

  return {
    result: `Rendered a fresh wallpaper — ${render.task_count} tasks, ${render.done_count} done.`,
    effect: 'wallpaper',
  };
}

/**
 * Dispatches one tool call.
 *
 * Never throws: a failure is returned to the model as text so it can tell the
 * user what went wrong, rather than collapsing the whole turn.
 */
export async function runTool(
  name: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  try {
    switch (name) {
      case 'create_task':
        return await createTask(ctx, String(input.title ?? ''));
      case 'set_task_completed':
        return await setTaskCompleted(
          ctx,
          String(input.query ?? ''),
          input.completed === undefined ? true : Boolean(input.completed),
        );
      case 'delete_task':
        return await deleteTask(ctx, String(input.query ?? ''));
      case 'rename_task':
        return await renameTask(ctx, String(input.query ?? ''), String(input.title ?? ''));
      case 'list_tasks':
        return { result: describe(await loadTasks(ctx.userId)) };
      case 'set_overlay':
        return await setOverlay(ctx, input);
      case 'render_wallpaper':
        return await renderWallpaper(ctx);
      default:
        return { result: `Unknown tool "${name}".` };
    }
  } catch (err) {
    logger.error({ err, tool: name, userId: ctx.userId }, 'agent tool failed');
    return { result: `That failed: ${err instanceof Error ? err.message : 'unknown error'}` };
  }
}
