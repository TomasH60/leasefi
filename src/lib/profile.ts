import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function readCopEnv(name: `COP_${string}`): string | undefined {
  return process.env[name] ?? process.env[`LEASEFI_${name.slice('COP_'.length)}`];
}

export function defaultProfileDirectory(): string {
  const configHome = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  const current = join(configHome, 'cop');
  const legacy = join(configHome, 'leasefi');
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}
