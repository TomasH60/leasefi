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
const kubectl = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({
  execFile: Object.assign(() => {}, { [Symbol.for('nodejs.util.promisify.custom')]: kubectl }),
}));
vi.mock('@akashnetwork/chain-sdk', async (importOriginal) => ({
  yaml: (await importOriginal<typeof import('@akashnetwork/chain-sdk')>()).yaml,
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
  vi.stubEnv('HOME', directory);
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
  kubectl.mockRejectedValue(Object.assign(new Error('kubectl unavailable'), { code: 'ENOENT' }));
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
  expect(output).toContain('  [✓] Akash RPC and gRPC network · sandbox-2');
  expect(output).toContain(`  [✓] Provider registered on Akash · ${provider}`);
  expect(output).toContain('  [✓] Provider gateway reachable · gRPC port 8444');
  expect(output).toContain(`Order ${orderId} · tenant`);
  expect(output.join('\n')).toContain('Tenant client certificate published');
  expect(output.join('\n')).not.toContain('Kubernetes cluster ready');
  expect(kubectl).not.toHaveBeenCalled();
  expect(output.join('\n').match(/Docs · /g)).toHaveLength(2);
  expect(output.join('\n')).toMatch(
    /\[✗\] Akash tenant address recorded\n {2}Docs · https:\/\/github\.com\/[^\n]+#list-compute-option-claims-from-anvil/,
  );
  expect(output).toContain(
    '  Docs · https://tomash60.github.io/leasefi/use-leasefi/#import-the-prepared-wallet',
  );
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

it('runs provider PC diagnostics and skips the gateway when registration is missing', async () => {
  await saveOrder(providerEvm);
  await mkdir(join(directory, 'akash-lab'));
  await writeFile(
    join(directory, 'akash-lab', 'provider.yaml'),
    `from: "${provider}"\nchainid: sandbox-2\nnode: "https://rpc.example.test"\n`,
  );
  kubectl.mockImplementation(async (_command: string, args: string[]) => ({
    stdout: args.includes('logs') ? 'insufficient funds\nprivate log data' : '',
  }));
  sdk.getProvider.mockRejectedValue(new Error('invalid provider: address not found'));

  await OrderStatus.run([orderId], root);

  expect(kubectl).toHaveBeenCalledWith(
    'kubectl',
    ['-n', 'akash-services', 'logs', 'akash-provider-0', '-c', 'init', '--tail=100'],
    expect.objectContaining({ timeout: 8_000 }),
  );
  expect(output).toContain(
    '  [✓] Provider Helm values configured · sandbox-2 · https://rpc.example.test',
  );
  expect(output).toContain('  [✓] Provider service running');
  expect(output).toContain('  [✗] Provider init logs · Init reported insufficient funds or fees');
  expect(output).toContain(
    '    Docs · https://tomash60.github.io/leasefi/guides/provider-service/#step-4-create-and-fund-the-provider-wallet-optional',
  );
  expect(output.join('\n')).not.toContain('private log data');
  expect(output).toContain(
    '  [✗] Provider registered on Akash · Could not query sandbox-2: invalid provider: address not found',
  );
  expect(output).toContain(
    '  [ ] Provider gateway reachable · Waiting for on-chain provider registration',
  );
  expect(output.join('\n')).toContain(
    '  [✗] Provider registered on Akash · Could not query sandbox-2: invalid provider: address not found\n' +
      '    Docs · https://tomash60.github.io/leasefi/guides/provider-service/#step-6-install-and-verify-the-provider\n' +
      '  [ ] Provider gateway reachable · Waiting for on-chain provider registration\n' +
      '[ ] Kubernetes cluster ready · kubectl get nodes',
  );
  expect(sdk.getStatus).not.toHaveBeenCalled();
});

it('marks the step failed when gRPC reports a different network', async () => {
  sdk.getLatestBlock.mockResolvedValue({ block: { header: { chainId: 'akashnet-2' } } });
  await OrderStatus.run([orderId], root);
  expect(sdk.getProvider).not.toHaveBeenCalled();
  expect(output).toContain(
    '[✗] Akash network and provider reachable · Network mismatch: expected sandbox-2, RPC=sandbox-2, gRPC=akashnet-2.',
  );
  expect(output).toContain(
    '    Docs · https://tomash60.github.io/leasefi/use-leasefi/#select-the-same-network-and-provider',
  );
});

it('reports when the assigned provider gateway is unavailable', async () => {
  sdk.getStatus.mockRejectedValue(new Error('Connection refused'));
  await OrderStatus.run([orderId], root);
  expect(output).toContain(
    `[✗] Akash network and provider reachable · Provider ${provider} is unavailable: Connection refused`,
  );
  expect(output).toContain(
    '    Docs · https://tomash60.github.io/leasefi/guides/tenant-setup/#test-from-the-tenant',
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
