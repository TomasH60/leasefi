import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isAddress, zeroAddress } from 'viem';
import { defaultProfileDirectory, readCopEnv } from '../lib/profile.js';

export interface TenantConfig {
  network: string;
  rpc: string;
  grpc: string;
  gasPrice: string;
  walletFile?: string;
  provider?: string;
  providerCa?: string;
  evmRpc?: string;
  optionsRegistry?: string;
}
export const defaultTenantConfig: TenantConfig = {
  network: 'sandbox-2',
  rpc: 'https://rpc.sandbox-2.aksh.pw:443',
  grpc: 'https://grpc.sandbox-2.aksh.pw:443',
  gasPrice: '0.025uakt',
};
export function dataDirectory(): string {
  return resolve(readCopEnv('COP_CONFIG_DIR') ?? defaultProfileDirectory());
}
const configPaths = {
  'akash.network': 'network',
  'akash.rpc': 'rpc',
  'akash.grpc': 'grpc',
  'akash.gasPrice': 'gasPrice',
  'akash.walletFile': 'walletFile',
  'akash.provider': 'provider',
  'akash.providerCa': 'providerCa',
  'evm.rpc': 'evmRpc',
  'evm.optionsRegistry': 'optionsRegistry',
} as const satisfies Record<string, keyof TenantConfig>;
const flatKeys = new Set<string>(Object.values(configPaths));
export const configKeys = [...Object.keys(configPaths), ...flatKeys];

function isConfigObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateConfig(value: unknown): asserts value is Partial<TenantConfig> {
  if (!isConfigObject(value)) throw new Error('Invalid CLI configuration.');
  for (const [key, item] of Object.entries(value)) {
    if (!flatKeys.has(key) || typeof item !== 'string' || !item.trim())
      throw new Error(`Invalid configuration entry: ${key}`);
    if (key === 'rpc' || key === 'grpc' || key === 'evmRpc') {
      const url = new URL(item);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw new Error(`Invalid ${key} URL.`);
    }
    if (key === 'optionsRegistry' && (!isAddress(item) || item === zeroAddress))
      throw new Error('optionsRegistry must be a nonzero EVM contract address.');
    if (key === 'network' && !/^[a-zA-Z0-9_-]+$/.test(item))
      throw new Error('Invalid network chain ID.');
    if (key === 'gasPrice' && !/^(?:0|[1-9]\d*)(?:\.\d+)?uakt$/.test(item))
      throw new Error('gasPrice must be a decimal amount followed by uakt.');
  }
}
export function groupConfig(config: Partial<TenantConfig>) {
  const { evmRpc, optionsRegistry, ...akash } = config;
  return { akash, evm: { rpc: evmRpc, optionsRegistry } };
}

async function readSavedConfig(path: string): Promise<Partial<TenantConfig>> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  if (!isConfigObject(value)) throw new Error('Invalid CLI configuration.');
  if (!Object.hasOwn(value, 'akash') && !Object.hasOwn(value, 'evm')) {
    validateConfig(value);
    return value;
  }

  const flat: Record<string, unknown> = {};
  for (const [section, entries] of Object.entries(value)) {
    if ((section !== 'akash' && section !== 'evm') || !isConfigObject(entries)) {
      throw new Error(`Invalid configuration section: ${section}`);
    }
    for (const [key, item] of Object.entries(entries)) {
      const configPath = `${section}.${key}`;
      if (!Object.hasOwn(configPaths, configPath)) {
        throw new Error(`Invalid configuration entry: ${configPath}`);
      }
      flat[configPaths[configPath as keyof typeof configPaths]] = item;
    }
  }
  validateConfig(flat);
  return flat;
}

export async function readConfig(overrides: Partial<TenantConfig> = {}): Promise<TenantConfig> {
  const stored = await readSavedConfig(join(dataDirectory(), 'config.json'));
  const env: Partial<TenantConfig> = {};
  const names = {
    network: 'COP_NETWORK',
    rpc: 'COP_RPC_URL',
    grpc: 'COP_GRPC_URL',
    walletFile: 'COP_WALLET_FILE',
    provider: 'COP_PROVIDER',
    providerCa: 'COP_PROVIDER_CA',
    gasPrice: 'COP_GAS_PRICE',
    evmRpc: 'COP_OPTIONS_RPC_URL',
    optionsRegistry: 'COP_OPTIONS_REGISTRY',
  } as const;
  for (const [key, name] of Object.entries(names)) {
    const value = readCopEnv(name);
    if (value) env[key as keyof TenantConfig] = value;
  }
  const config = { ...defaultTenantConfig, ...stored, ...env, ...overrides };
  validateConfig(config);
  return config;
}
export async function setConfig(key: string, value: string): Promise<void> {
  const field = Object.hasOwn(configPaths, key)
    ? configPaths[key as keyof typeof configPaths]
    : key;
  if (!flatKeys.has(field)) throw new Error(`Invalid configuration entry: ${key}`);

  const path = join(dataDirectory(), 'config.json');
  const current = await readSavedConfig(path);
  const next = {
    ...current,
    [field]: field === 'walletFile' || field === 'providerCa' ? resolve(value) : value,
  };
  validateConfig(next);
  await writePrivateJson(path, groupConfig(next));
}
export function json(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item: unknown) =>
      typeof item === 'bigint'
        ? item.toString()
        : item instanceof Uint8Array
          ? Buffer.from(item).toString('base64')
          : item,
    2,
  );
}
export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, json(value) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}
