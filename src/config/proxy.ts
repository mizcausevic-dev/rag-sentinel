import { isIP } from 'node:net';
import type { Request } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';

export function trustedProxies(value?: string): false | string[] {
  if (!value) return false;
  const addresses = value.split(',').map(ip => ip.trim());
  if (addresses.some(ip => !isIP(ip) || ip.includes('%'))) {
    throw new Error('RAG_SENTINEL_TRUSTED_PROXIES must list exact proxy IP addresses.');
  }
  return addresses;
}

export function clientKey(req: Request): string {
  const candidate = req.ip;
  const ip = candidate && isIP(candidate) && !candidate.includes('%') ? candidate : req.socket.remoteAddress;
  return ip ? ipKeyGenerator(ip) : 'unknown';
}
