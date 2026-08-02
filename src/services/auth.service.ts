import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { env } from '../config/env.js';
import { supabase } from '../lib/supabase.js';
import { ApiError } from '../lib/errors.js';

export interface AuthUser {
  id: string;
  email: string;
  display_name: string | null;
  created_at: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: string;
}

const PUBLIC_USER_COLUMNS = 'id, email, display_name, created_at';

/** Refresh tokens are opaque random strings; we only ever store their SHA-256. */
function hashRefreshToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Rough TTL parser for the few suffixes we support in config. */
function ttlToMs(ttl: string): number {
  const match = /^(\d+)([smhd])$/.exec(ttl);
  if (!match) throw new Error(`Unsupported TTL format: ${ttl}`);
  const value = Number(match[1]);
  const unit = match[2] as 's' | 'm' | 'h' | 'd';
  const factor = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
  return value * factor;
}

function signAccessToken(user: { id: string; email: string }): string {
  return jwt.sign({ sub: user.id, email: user.email }, env.JWT_SECRET, {
    expiresIn: env.JWT_ACCESS_TTL,
    issuer: 'kian-api',
  } as SignOptions);
}

async function issueTokens(user: { id: string; email: string }): Promise<TokenPair> {
  const refreshToken = crypto.randomBytes(48).toString('base64url');
  const expiresAt = new Date(Date.now() + ttlToMs(env.JWT_REFRESH_TTL));

  const { error } = await supabase.from('refresh_tokens').insert({
    user_id: user.id,
    token_hash: hashRefreshToken(refreshToken),
    expires_at: expiresAt.toISOString(),
  });
  if (error) throw new Error(`Failed to persist refresh token: ${error.message}`);

  return {
    accessToken: signAccessToken(user),
    refreshToken,
    expiresIn: env.JWT_ACCESS_TTL,
  };
}

export async function register(input: {
  email: string;
  password: string;
  displayName?: string;
}): Promise<{ user: AuthUser; tokens: TokenPair }> {
  const email = input.email.toLowerCase().trim();

  const { data: existing } = await supabase
    .from('users')
    .select('id')
    .eq('email', email)
    .maybeSingle();

  if (existing) throw ApiError.conflict('An account with that email already exists');

  const passwordHash = await bcrypt.hash(input.password, 12);

  const { data, error } = await supabase
    .from('users')
    .insert({
      email,
      password_hash: passwordHash,
      display_name: input.displayName ?? null,
    })
    .select(PUBLIC_USER_COLUMNS)
    .single();

  if (error || !data) throw new Error(`Failed to create user: ${error?.message}`);

  // Give every new user their default config rows so the wallpaper engine and
  // the settings page always have something to read.
  await Promise.all([
    supabase.from('overlay_settings').insert({ user_id: data.id }),
    supabase.from('user_preferences').insert({ user_id: data.id }),
  ]);

  const user = data as AuthUser;
  return { user, tokens: await issueTokens({ id: user.id, email: user.email }) };
}

export async function login(input: {
  email: string;
  password: string;
}): Promise<{ user: AuthUser; tokens: TokenPair }> {
  const email = input.email.toLowerCase().trim();

  const { data, error } = await supabase
    .from('users')
    .select(`${PUBLIC_USER_COLUMNS}, password_hash`)
    .eq('email', email)
    .maybeSingle();

  if (error) throw new Error(`Lookup failed: ${error.message}`);

  // Compare against a dummy hash when the user is missing so that a bad email
  // and a bad password take the same amount of time.
  const hash =
    (data as { password_hash?: string } | null)?.password_hash ??
    '$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvaliduu';

  const ok = await bcrypt.compare(input.password, hash);
  if (!data || !ok) throw ApiError.unauthorized('Invalid email or password');

  const { password_hash: _ignored, ...user } = data as AuthUser & { password_hash: string };
  return { user, tokens: await issueTokens({ id: user.id, email: user.email }) };
}

/** Rotates the refresh token: the presented one is revoked, a new pair issued. */
export async function refresh(refreshToken: string): Promise<TokenPair> {
  const tokenHash = hashRefreshToken(refreshToken);

  const { data: row, error } = await supabase
    .from('refresh_tokens')
    .select('id, user_id, expires_at, revoked_at')
    .eq('token_hash', tokenHash)
    .maybeSingle();

  if (error) throw new Error(`Refresh lookup failed: ${error.message}`);
  if (!row) throw ApiError.unauthorized('Invalid refresh token');
  if (row.revoked_at) throw ApiError.unauthorized('Refresh token has been revoked');
  if (new Date(row.expires_at) < new Date()) {
    throw ApiError.unauthorized('Refresh token has expired');
  }

  await supabase
    .from('refresh_tokens')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', row.id);

  const { data: user } = await supabase
    .from('users')
    .select('id, email')
    .eq('id', row.user_id)
    .single();

  if (!user) throw ApiError.unauthorized('User no longer exists');
  return issueTokens(user as { id: string; email: string });
}

export async function logout(refreshToken: string): Promise<void> {
  await supabase
    .from('refresh_tokens')
    .update({ revoked_at: new Date().toISOString() })
    .eq('token_hash', hashRefreshToken(refreshToken))
    .is('revoked_at', null);
}

/** Re-authentication for destructive actions the access token alone shouldn't buy. */
export async function verifyPassword(userId: string, password: string): Promise<boolean> {
  const { data } = await supabase
    .from('users')
    .select('password_hash')
    .eq('id', userId)
    .maybeSingle();

  if (!data) return false;
  return bcrypt.compare(password, (data as { password_hash: string }).password_hash);
}

/** Every child table cascades off users.id, so this is genuinely everything. */
export async function deleteAccount(userId: string): Promise<void> {
  const { error } = await supabase.from('users').delete().eq('id', userId);
  if (error) throw new Error(`Failed to delete account: ${error.message}`);
}

export async function getUserById(id: string): Promise<AuthUser | null> {
  const { data } = await supabase
    .from('users')
    .select(PUBLIC_USER_COLUMNS)
    .eq('id', id)
    .maybeSingle();
  return (data as AuthUser) ?? null;
}
