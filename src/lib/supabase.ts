import { createClient } from '@supabase/supabase-js';
import { env } from '../config/env.js';

/**
 * Server-side Supabase client.
 *
 * Uses the service-role key, which bypasses RLS — every query here runs with
 * full table access. All authorization is enforced in the API layer by scoping
 * queries to the authenticated `user_id`. Never ship this key to a client.
 */
export const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
});
