import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dataDirectory, readConfig, setConfig } from '../../src/services/config-service.js';
import { getDefaultWalletPath } from '../../src/services/wallet-service.js';
import { getConfiguredWalletPath } from '../../src/lib/wallet-flags.js';
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'cop-config-'));
  vi.stubEnv('COP_CONFIG_DIR', directory);
  vi.stubEnv('COP_WALLET_FILE', '');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});
it('applies flags over environment over saved configuration', async () => {
  await setConfig('akash.network', 'saved-1');
  vi.stubEnv('COP_NETWORK', 'env-1');
  expect((await readConfig()).network).toBe('env-1');
  expect((await readConfig({ network: 'flag-1' })).network).toBe('flag-1');
});
it('retains existing profiles and gives the new environment variable precedence', async () => {
  vi.stubEnv('COP_CONFIG_DIR', undefined);
  vi.stubEnv('LEASEFI_CONFIG_DIR', undefined);
  vi.stubEnv('COP_NETWORK', undefined);
  vi.stubEnv('XDG_CONFIG_HOME', directory);

  const current = join(directory, 'cop');
  const legacy = join(directory, 'leasefi');
  expect(dataDirectory()).toBe(current);
  await mkdir(legacy);
  await writeFile(join(legacy, 'config.json'), JSON.stringify({ network: 'saved-legacy' }));
  expect((await readConfig()).network).toBe('saved-legacy');
  expect(getDefaultWalletPath()).toBe(join(legacy, 'wallet.json'));

  vi.stubEnv('LEASEFI_NETWORK', 'env-legacy');
  expect((await readConfig()).network).toBe('env-legacy');
  vi.stubEnv('COP_NETWORK', 'env-cop');
  expect((await readConfig()).network).toBe('env-cop');

  await mkdir(current);
  expect(dataDirectory()).toBe(current);
  expect(getDefaultWalletPath()).toBe(join(current, 'wallet.json'));
});
it('resolves options EVM settings independently of tenant and bridge settings', async () => {
  const registry = '0x0000000000000000000000000000000000000001';
  vi.stubEnv('COP_OPTIONS_RPC_URL', '');
  vi.stubEnv('COP_OPTIONS_REGISTRY', '');
  vi.stubEnv('COP_EVM_RPC_URL', 'http://127.0.0.1:9545');
  await setConfig('evm.rpc', 'http://127.0.0.1:8545');
  await setConfig('evm.optionsRegistry', registry);
  expect(await readConfig()).toMatchObject({
    evmRpc: 'http://127.0.0.1:8545',
    optionsRegistry: registry,
  });
  vi.stubEnv('COP_OPTIONS_RPC_URL', 'http://127.0.0.1:18545');
  expect((await readConfig()).evmRpc).toBe('http://127.0.0.1:18545');
  expect((await readConfig({ evmRpc: 'http://127.0.0.1:28545' })).evmRpc).toBe(
    'http://127.0.0.1:28545',
  );
  await expect(setConfig('optionsRegistry', 'akash1example')).rejects.toThrow(
    'EVM contract address',
  );
  await expect(setConfig('evmRpc', 'https://user:password@example.org')).rejects.toThrow(
    'Invalid evmRpc',
  );
});
it('does not persist secrets or unsafe endpoint credentials', async () => {
  await expect(setConfig('privateKey', 'secret')).rejects.toThrow('Invalid configuration');
  await expect(setConfig('rpc', 'https://user:password@example.org')).rejects.toThrow(
    'Invalid rpc',
  );
});
it('uses a saved wallet path across old and new command groups', async () => {
  await setConfig('akash.walletFile', join(directory, 'wallet.json'));
  expect(await getConfiguredWalletPath()).toBe(join(directory, 'wallet.json'));
  vi.stubEnv('COP_WALLET_FILE', join(directory, 'env.json'));
  expect(await getConfiguredWalletPath()).toBe(join(directory, 'env.json'));
  expect(await getConfiguredWalletPath(join(directory, 'flag.json'))).toBe(
    join(directory, 'flag.json'),
  );
});

it('rewrites a flat file with both chain sections when setting a value', async () => {
  const path = join(directory, 'config.json');
  const registry = '0x0000000000000000000000000000000000000001';
  const stored = {
    network: 'sandbox-2',
    evmRpc: 'http://127.0.0.1:8545',
    optionsRegistry: registry,
  };
  await writeFile(path, JSON.stringify(stored));
  vi.stubEnv('COP_OPTIONS_RPC_URL', 'http://127.0.0.1:18545');
  expect(await readConfig()).toMatchObject({ ...stored, evmRpc: 'http://127.0.0.1:18545' });

  await setConfig('akash.rpc', 'http://127.0.0.1:26657');
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
    akash: { network: 'sandbox-2', rpc: 'http://127.0.0.1:26657' },
    evm: { rpc: stored.evmRpc, optionsRegistry: registry },
  });
  expect((await readConfig()).optionsRegistry).toBe(registry);
});
