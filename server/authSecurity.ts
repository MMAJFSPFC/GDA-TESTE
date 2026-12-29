import type { RequestHandler } from 'express';

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
export function validNewPassword(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length >= PASSWORD_MIN_LENGTH && value.length <= PASSWORD_MAX_LENGTH;
}

type Bucket = { attempts: number; expiresAt: number };
/** Bounded, process-local throttling for the single-instance VPS. Not an account lock. */
export class LoginAttemptLimiter {
  private buckets = new Map<string, Bucket>();
  constructor(private readonly now = Date.now, private readonly windowMs = 15 * 60 * 1000, private readonly maxBuckets = 10000) {}
  attempt(ip: string, identifier: string): { allowed: boolean; retryAfter: number } {
    const now = this.now();
    for (const [key, value] of this.buckets) if (value.expiresAt <= now) this.buckets.delete(key);
    const keys = [`ip:${ip}`, `pair:${ip}:${identifier}`];
    const limits = [100, 10];
    const blocked = keys.map((key, index) => ({ bucket: this.buckets.get(key), limit: limits[index] }))
      .filter(({bucket, limit}) => bucket && bucket.attempts >= limit);
    if (blocked.length) return { allowed: false, retryAfter: Math.max(...blocked.map(({bucket}) => Math.ceil((bucket!.expiresAt - now) / 1000))) };
    for (const key of keys) {
      if (!this.buckets.has(key)) {
        if (this.buckets.size >= this.maxBuckets) this.buckets.delete(this.buckets.keys().next().value!);
        this.buckets.set(key, { attempts: 0, expiresAt: now + this.windowMs });
      }
      this.buckets.get(key)!.attempts++;
    }
    return { allowed: true, retryAfter: 0 };
  }
  success(ip: string, identifier: string): void { this.buckets.delete(`pair:${ip}:${identifier}`); }
}

export const loginAttempts = new LoginAttemptLimiter();
export const protectLogin: RequestHandler = (req, res, next) => {
  const { email, password } = req.body ?? {};
  // Keep old passwords usable; the stronger policy applies only when setting a new one.
  if (typeof email !== 'string' || !email.trim() || email.length > 320 || typeof password !== 'string' || !password || password.length > 1024) {
    res.status(400).json({ error: 'Informe usuário/e-mail e senha válidos.' }); return;
  }
  const decision = loginAttempts.attempt(req.ip || req.socket.remoteAddress || 'unknown', email.trim().toLowerCase());
  if (!decision.allowed) {
    res.setHeader('Retry-After', String(decision.retryAfter));
    res.status(429).json({ error: 'Muitas tentativas de acesso. Aguarde e tente novamente.' }); return;
  }
  next();
};
