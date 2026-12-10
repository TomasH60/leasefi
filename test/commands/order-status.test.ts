import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import OrderStatus from '../../src/commands/order/status.js';
import { ProviderClient } from '../../src/services/provider-client.js';
import { initSDL, loadSDL } from '../../src/services/sdl-service.js';
import { TenantService } from '../../src/services/tenant-service.js';
import { WalletService } from '../../src/services/wallet-service.js';

const sdk = vi.hoisted(() => ({
  getLatestBlock: vi.fn(),
  getAllBalances: vi.fn(),
  getParams: vi.fn(),
  getProvider: vi.fn(),
  getStatus: vi.fn(),
}));
const kubectl = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({
  execFile: Object.assign(() => {}, { [Symbol.for('nodejs.util.promisify.custom')]: kubectl }),
}));
vi.mock('@akashnetwork/chain-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@akashnetwork/chain-sdk')>()),
  createChainNodeSDK: () => ({
    cosmos: {
      base: { tendermint: { v1beta1: { getLatestBlock: sdk.getLatestBlock } } },
      bank: { v1beta1: { getAllBalances: sdk.getAllBalances } },
    },
    akash: {
      provider: { v1beta4: { getProvider: sdk.getProvider } },
      deployment: { v1beta4: { getParams: sdk.getParams } },
    },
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
const tenant = 'akash1wjtsnexna2a2fs4dcfxzqpw3tnugleepvwxgjl';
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
        akashTenantAddress: tenant,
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

function unlockTenantWallet() {
  vi.stubEnv('LEASEFI_WALLET_PASSWORD', 'test password');
  vi.spyOn(WalletService.prototype, 'load').mockResolvedValue({
    address: tenant,
    path: join(directory, 'wallet.json'),
    signer: { getAccounts: async () => [], signDirect: vi.fn() },
  });
}

it('stops at the tenant wallet check when the password is missing', async () => {
  await OrderStatus.run([orderId], root);
  expect(output).toContain(`[✓] Akash tenant address recorded · ${tenant}`);
  expect(output).toContain(
    '[✗] Step 1. Import the prepared wallet · Set LEASEFI_WALLET_PASSWORD to unlock the encrypted wallet.',
  );
  expect(output).toContain(
    '  Docs · https://tomash60.github.io/leasefi/use-leasefi/#import-the-prepared-wallet',
  );
  expect(output).toContain('[ ] Step 2. Select the same network and provider · Blocked by Step 1');
  expect(sdk.getLatestBlock).not.toHaveBeenCalled();
  expect(sdk.getProvider).not.toHaveBeenCalled();
});

it('checks the claim provider before checking the tenant certificate', async () => {
  unlockTenantWallet();
  const cert = vi
    .spyOn(TenantService.prototype, 'certificate')
    .mockRejectedValue(Object.assign(new Error('missing certificate'), { code: 'ENOENT' }));
  await OrderStatus.run([orderId], root);
  expect(sdk.getProvider).toHaveBeenCalledExactlyOnceWith({ owner: provider });
  expect(sdk.getStatus).toHaveBeenCalledOnce();
  expect(output).toContain(
    `[✓] Step 2. Select the same network and provider · sandbox-2 · ${provider}`,
  );
  expect(output).toContain('  [✓] Provider gateway reachable · gRPC port 8444');
  expect(output).toContain(
    '[✗] Step 3. Prepare LeaseFi’s client certificate · Tenant client certificate is missing. Run leasefi cert create --yes.',
  );
  expect(output).toContain('[ ] Step 4. Verify the workload and funds · Blocked by Step 3');
  expect(cert).toHaveBeenCalledExactlyOnceWith(tenant);
  expect(sdk.getAllBalances).not.toHaveBeenCalled();
  expect(kubectl).not.toHaveBeenCalled();
});

function prepareTenantCertificate() {
  unlockTenantWallet();
  vi.spyOn(TenantService.prototype, 'certificate').mockResolvedValue({
    cert: 'tenant cert',
    publicKey: 'public key',
    privateKey: 'private key',
  });
  vi.spyOn(TenantService.prototype, 'certificates').mockResolvedValue({
    certificates: [
      {
        serial: '1',
        certificate: { state: 1, cert: Buffer.from('tenant cert'), pubkey: new Uint8Array() },
      },
    ],
  });
}

it('blocks readiness while waiting for an explicit tenant deployment sequence', async () => {
  prepareTenantCertificate();
  const file = join(directory, 'ssh.yaml');
  await initSDL(file);
  sdk.getParams.mockResolvedValue({
    params: { minDeposits: [{ denom: 'uact', amount: '500000' }] },
  });
  sdk.getAllBalances.mockResolvedValue({
    balances: [
      { denom: 'uact', amount: '500000' },
      { denom: 'uakt', amount: '1000' },
    ],
  });
  const deployment = vi.spyOn(TenantService.prototype, 'deployment');

  await OrderStatus.run([orderId, '--sdl', file], root);

  expect(output).toContain(
    '[✓] Step 4. Verify the workload and funds · SDL valid · minimum deposit 500000uact covered · AKT available for fees',
  );
  expect(output).toContain(
    '[ ] Step 5. Create the deployment and select a bid · Create the deployment, then rerun with --dseq <sequence>.',
  );
  expect(output).toContain('[ ] Step 6. Send the same SDL and check readiness · Blocked by Step 5');
  expect(deployment).not.toHaveBeenCalled();
});

it('checks the selected deployment and each lease without requiring the escrowed deposit again', async () => {
  prepareTenantCertificate();
  const file = join(directory, 'ssh.yaml');
  await initSDL(file);
  const sdl = await loadSDL(file);
  const deployment = vi.spyOn(TenantService.prototype, 'deployment').mockResolvedValue({
    deployment: { state: 1, hash: sdl.hash },
    groups: [{ id: { gseq: 1 } }, { id: { gseq: 2 } }],
  } as Awaited<ReturnType<TenantService['deployment']>>);
  const leases = vi.spyOn(TenantService.prototype, 'leases').mockResolvedValue({
    leases: [1, 2].map((gseq) => ({ lease: { id: { provider, gseq, oseq: 1 } } })),
  } as Awaited<ReturnType<TenantService['leases']>>);
  const status = vi.spyOn(ProviderClient.prototype, 'status').mockResolvedValue({
    services: { ssh: { available: 1, total: 1 } },
  });

  await OrderStatus.run([orderId, '--sdl', file, '--dseq', '1234'], root);

  expect(deployment).toHaveBeenCalledExactlyOnceWith(tenant, '1234');
  expect(leases).toHaveBeenCalledExactlyOnceWith(tenant, '1234', { provider });
  expect(status.mock.calls).toEqual([
    ['1234', { provider, gseq: 1, oseq: 1 }],
    ['1234', { provider, gseq: 2, oseq: 1 }],
  ]);
  expect(output).toContain(
    '[✓] Step 6. Send the same SDL and check readiness · Provider reports the workloads for deployment 1234 ready',
  );
  expect(sdk.getAllBalances).not.toHaveBeenCalled();
});

it('blocks later provider checks if Kubernetes is unavailable', async () => {
  await saveOrder(providerEvm);
  await OrderStatus.run([orderId], root);
  expect(output).toContain(`Order ${orderId} · provider`);
  expect(output).toContain(`[✓] Akash provider address recorded · ${provider}`);
  expect(output).toContain(
    '[✗] Step 1. Configure the Kubernetes cluster on the provider PC · kubectl is unavailable on this machine.',
  );
  expect(output).toContain(
    '[ ] Step 2. Prepare Kubernetes and install the Akash operators · Blocked by Step 1',
  );
  expect(output).toContain('[ ] Step 7. Expose provider API · Blocked by Step 1');
  expect(output.join('\n')).not.toContain('Tenant wallet ready');
  expect(kubectl).toHaveBeenCalledOnce();
  expect(sdk.getLatestBlock).not.toHaveBeenCalled();
});

async function prepareProviderOrder() {
  await saveOrder(providerEvm);
  const lab = join(directory, 'akash-lab');
  await mkdir(lab);
  await Promise.all([
    writeFile(join(lab, 'provider-address.txt'), provider),
    writeFile(join(lab, 'price_script.sh'), '#!/bin/sh'),
    writeFile(join(lab, 'key.txt'), 'test key'),
    writeFile(join(lab, 'key-pass.txt'), 'test password'),
    writeFile(
      join(lab, 'provider.yaml'),
      `from: ${provider}\nchainid: sandbox-2\nnode: https://rpc.example.test\n` +
        `key: ${Buffer.from('test key').toString('base64')}\n` +
        `keysecret: ${Buffer.from('test password').toString('base64')}\n`,
    ),
  ]);
  sdk.getAllBalances.mockResolvedValue({ balances: [{ denom: 'uakt', amount: '1000' }] });
}

const readyNodes = JSON.stringify({
  items: [{ status: { conditions: [{ type: 'Ready', status: 'True' }] } }],
});

it('stops at provider installation and reads previous init logs for the failure', async () => {
  await prepareProviderOrder();
  kubectl.mockImplementation(async (_command: string, args: string[]) => {
    if (args.includes('nodes')) return { stdout: readyNodes };
    if (args.includes('statefulset/akash-provider')) throw new Error('rollout timed out');
    return {
      stdout: args.includes('logs') ? 'failed to decrypt private key: EOF\nprivate log data' : '',
    };
  });

  await OrderStatus.run([orderId], root);

  expect(kubectl).toHaveBeenLastCalledWith(
    'kubectl',
    ['-n', 'akash-services', 'logs', 'akash-provider-0', '-c', 'init', '--tail=100', '--previous'],
    expect.objectContaining({ timeout: 8_000 }),
  );
  expect(output).toContain(
    '[✓] Step 5. Create the provider configuration · sandbox-2 · https://rpc.example.test',
  );
  expect(output).toContain(
    '[✗] Step 6. Install and verify the provider · Provider init could not load the key. Verify the export password and reapply the Helm values.',
  );
  expect(output).toContain(
    '  Docs · https://tomash60.github.io/leasefi/guides/provider-service/#step-6-install-and-verify-the-provider',
  );
  expect(output).toContain('[ ] Step 7. Expose provider API · Blocked by Step 6');
  expect(output.join('\n')).not.toContain('private log data');
  expect(sdk.getProvider).not.toHaveBeenCalled();
});

it('checks provider registration before verifying LAN listeners', async () => {
  await prepareProviderOrder();
  kubectl.mockImplementation(async (command: string, args: string[]) => {
    if (args.includes('nodes')) return { stdout: readyNodes };
    if (command === 'ss') {
      expect(sdk.getProvider).toHaveBeenCalledWith({ owner: provider });
      return {
        stdout: 'LISTEN 0 128 192.168.100.20:8443 0.0.0.0:*\nLISTEN 0 128 127.0.0.1:8444 0.0.0.0:*',
      };
    }
    return { stdout: '' };
  });
  await OrderStatus.run([orderId], root);
  expect(output).toContain(
    '[✓] Step 6. Install and verify the provider · Provider rollout is ready and registered on sandbox-2',
  );
  expect(output).toContain(
    '[✗] Step 7. Expose provider API · No listener outside loopback on TCP 8444. Check the LAN port forward.',
  );
});

it('marks the step failed when gRPC reports a different network', async () => {
  unlockTenantWallet();
  sdk.getLatestBlock.mockResolvedValue({ block: { header: { chainId: 'akashnet-2' } } });
  await OrderStatus.run([orderId], root);
  expect(sdk.getProvider).not.toHaveBeenCalled();
  expect(output).toContain(
    '  [✗] Akash RPC and gRPC network · Network mismatch: expected sandbox-2, RPC=sandbox-2, gRPC=akashnet-2.',
  );
  expect(output).toContain(
    '    Docs · https://tomash60.github.io/leasefi/use-leasefi/#select-the-same-network-and-provider',
  );
});

it('reports when the assigned provider gateway is unavailable', async () => {
  unlockTenantWallet();
  sdk.getStatus.mockRejectedValue(new Error('Connection refused'));
  await OrderStatus.run([orderId], root);
  expect(output).toContain(
    `  [✗] Provider gateway reachable · Provider ${provider} is unavailable: Connection refused`,
  );
  expect(output).toContain(
    '    Docs · https://tomash60.github.io/leasefi/guides/tenant-setup/#test-from-the-tenant',
  );
  expect(output).toContain('[ ] Delivery confirmed');
});

it('shows a red failure marker and the cause when the RPC hostname does not resolve', async () => {
  unlockTenantWallet();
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
    expect.stringContaining('\u001b[31m[✗]\u001b[39m Akash RPC and gRPC network'),
  );
  expect(output).toContain(
    '  [✗] Akash RPC and gRPC network · Akash RPC request to https://rpc.example.test failed: getaddrinfo ENOTFOUND rpc.example.test',
  );
  expect(output).toContain('[ ] Delivery confirmed');
  expect(sdk.getLatestBlock).not.toHaveBeenCalled();
});
