import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import OrderStatus from '../../src/commands/order/status.js';

const sdk = vi.hoisted(() => ({
  getLatestBlock: vi.fn(),
  getProvider: vi.fn(),
  getStatus: vi.fn(),
}));
vi.mock('@akashnetwork/chain-sdk', () => ({
  createChainNodeSDK: () => ({
    cosmos: { base: { tendermint: { v1beta1: { getLatestBlock: sdk.getLatestBlock } } } },
    akash: { provider: { v1beta4: { getProvider: sdk.getProvider } } },
    [Symbol.asyncDispose]: async () => {},
  }),
  createProviderSDK: () => ({
    akash: { provider: { v1: { getStatus: sdk.getStatus } } },
    [Symbol.asyncDispose]: async () => {},
  }),
}));

const root = fileURLToPath(new URL('../../', import.meta.url));
const orderId = 'a'.repeat(64);
const provider = 'akash1wxr49evm8hddnx9ujsdtd86gk46s7ejnccqfmy';
const tenantEvm = '0x1111111111111111111111111111111111111111';
const providerEvm = '0x2222222222222222222222222222222222222222';
let directory: string;
let output: string[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'leasefi-order-status-'));
  vi.stubEnv('LEASEFI_CONFIG_DIR', directory);
  vi.stubEnv('LEASEFI_NETWORK', 'sandbox-2');
  vi.stubEnv('LEASEFI_RPC_URL', 'https://rpc.example.test');
  vi.stubEnv('LEASEFI_GRPC_URL', 'https://grpc.example.test');
  vi.stubEnv('LEASEFI_PROVIDER', 'akash1configuredprovider');
  vi.stubEnv('LEASEFI_WALLET_PASSWORD', '');
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        result: { node_info: { network: 'sandbox-2' }, sync_info: { catching_up: false } },
      }),
    }),
  );
  sdk.getLatestBlock.mockResolvedValue({ block: { header: { chainId: 'sandbox-2' } } });
  sdk.getProvider.mockResolvedValue({
    provider: { owner: provider, hostUri: 'https://provider.example.test:8443' },
  });
  sdk.getStatus.mockResolvedValue({ errors: [] });
  await mkdir(join(directory, 'claims'));
  await saveOrder(tenantEvm);
  output = [];
  vi.spyOn(console, 'log').mockImplementation((message) => {
    output.push(stripVTControlCharacters(String(message)));
  });
});

async function saveOrder(wallet: string) {
  await writeFile(
    join(directory, 'claims', `${orderId}.json`),
    JSON.stringify({
      id: orderId,
      wallet,
      claim: {
        exerciser: tenantEvm,
        provider: providerEvm,
        claimId: '1',
        slotStart: '0',
        slotEnd: '3600',
        deliveryConfirmed: false,
        akashProviderAddress: provider,
      },
    }),
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

it('checks the saved claim provider on the configured Akash network', async () => {
  await OrderStatus.run([orderId], root);
  expect(sdk.getProvider).toHaveBeenCalledWith({ owner: provider });
  expect(sdk.getStatus).toHaveBeenCalledOnce();
  expect(output).toContain(`[✓] Akash network and provider reachable · sandbox-2 · ${provider}`);
  expect(output).toContain(`Order ${orderId} · tenant`);
  expect(output.join('\n')).toContain('Tenant client certificate published');
  expect(output.join('\n')).not.toContain('Kubernetes cluster ready');
});

it('shows provider setup from the saved wallet role', async () => {
  await saveOrder(providerEvm);
  await OrderStatus.run([orderId], root);
  expect(output).toContain(`Order ${orderId} · provider`);
  expect(output).toContain(`[✓] Akash provider address recorded · ${provider}`);
  expect(output.join('\n')).toContain('Kubernetes cluster ready');
  expect(output.join('\n')).toContain('Provider Helm values configured');
  expect(output.join('\n')).not.toContain('Tenant wallet ready');
  expect(output.join('\n')).not.toContain('ACT deposit');
});

it('marks the step failed when gRPC reports a different network', async () => {
  sdk.getLatestBlock.mockResolvedValue({ block: { header: { chainId: 'akashnet-2' } } });
  await OrderStatus.run([orderId], root);
  expect(sdk.getProvider).not.toHaveBeenCalled();
  expect(output).toContain(
    '[✗] Akash network and provider reachable · Network mismatch: expected sandbox-2, RPC=sandbox-2, gRPC=akashnet-2.',
  );
});

it('reports when the assigned provider gateway is unavailable', async () => {
  sdk.getStatus.mockRejectedValue(new Error('Connection refused'));
  await OrderStatus.run([orderId], root);
  expect(output).toContain(
    `[✗] Akash network and provider reachable · Provider ${provider} is unavailable: Connection refused`,
  );
  expect(output).toContain('[ ] Delivery confirmed');
});

it('shows a red failure marker and the cause when the RPC hostname does not resolve', async () => {
  vi.mocked(fetch).mockRejectedValue(
    new TypeError('fetch failed', {
      cause: new Error('getaddrinfo ENOTFOUND rpc.example.test'),
    }),
  );
  const colorLevel = chalk.level;
  chalk.level = 1;
  try {
    await OrderStatus.run([orderId], root);
  } finally {
    chalk.level = colorLevel;
  }
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining('\u001b[31m[✗]\u001b[39m Akash network and provider reachable'),
  );
  expect(output).toContain(
    '[✗] Akash network and provider reachable · Akash RPC request to https://rpc.example.test failed: getaddrinfo ENOTFOUND rpc.example.test',
  );
  expect(output).toContain('[ ] Delivery confirmed');
  expect(sdk.getLatestBlock).not.toHaveBeenCalled();
});
