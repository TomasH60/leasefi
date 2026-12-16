import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import LeaseList from '../../src/commands/lease/list.js';
import LeaseRemove from '../../src/commands/lease/remove.js';
import LeaseStatus from '../../src/commands/lease/status.js';
import * as deploymentBinding from '../../src/services/deployment-binding.js';
import { ProviderClient } from '../../src/services/provider-client.js';
import { initSDL, loadSDL } from '../../src/services/sdl-service.js';
import { readLeaseDeployment } from '../../src/services/tenant-lease-deployment.js';
import { TenantService } from '../../src/services/tenant-service.js';
import { WalletService } from '../../src/services/wallet-service.js';

const sdk = vi.hoisted(() => ({
  getLatestBlock: vi.fn(),
  getBlockByHeight: vi.fn(),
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
      base: {
        tendermint: {
          v1beta1: { getLatestBlock: sdk.getLatestBlock, getBlockByHeight: sdk.getBlockByHeight },
        },
      },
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
const leaseId = 'a'.repeat(64);
const provider = 'akash1wxr49evm8hddnx9ujsdtd86gk46s7ejnccqfmy';
const tenant = 'akash1wjtsnexna2a2fs4dcfxzqpw3tnugleepvwxgjl';
const tenantEvm = '0x1111111111111111111111111111111111111111';
const providerEvm = '0x2222222222222222222222222222222222222222';
let directory: string;
let output: string[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'leasefi-lease-status-'));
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
  sdk.getBlockByHeight.mockResolvedValue({
    block: { header: { time: new Date('1970-01-01T00:05:00.000Z') } },
  });
  sdk.getProvider.mockResolvedValue({
    provider: { owner: provider, hostUri: 'https://provider.example.test:8443' },
  });
  sdk.getStatus.mockResolvedValue({ errors: [] });
  kubectl.mockRejectedValue(Object.assign(new Error('kubectl unavailable'), { code: 'ENOENT' }));
  await mkdir(join(directory, 'claims'));
  await saveLease(tenantEvm);
  output = [];
  vi.spyOn(console, 'log').mockImplementation((message) => {
    output.push(stripVTControlCharacters(String(message)));
  });
});

async function saveLease(wallet: string) {
  await writeFile(
    join(directory, 'claims', `${leaseId}.json`),
    JSON.stringify({
      id: leaseId,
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

it('lists and removes a saved lease by its existing ID', async () => {
  const liveLeases = vi.spyOn(TenantService.prototype, 'leases');
  await LeaseList.run([], root);
  expect(JSON.parse(output[0]!)).toMatchObject({ leases: [{ leaseId, role: 'tenant' }] });
  await LeaseRemove.run([leaseId], root);
  expect(JSON.parse(output[1]!)).toEqual({ leaseId, removed: true });
  await LeaseList.run([], root);
  expect(JSON.parse(output[2]!)).toEqual({ leases: [] });
  expect(liveLeases).not.toHaveBeenCalled();
});

it('queries live Akash leases when list receives a deployment sequence', async () => {
  vi.spyOn(TenantService.prototype, 'owner').mockResolvedValue(tenant);
  const liveLeases = vi.spyOn(TenantService.prototype, 'leases').mockResolvedValue({ leases: [] });
  await LeaseList.run(['1234', '--gseq', '2'], root);
  expect(liveLeases).toHaveBeenCalledWith(tenant, '1234', expect.objectContaining({ gseq: 2 }));
  expect(JSON.parse(output[0]!)).toEqual({ leases: [] });
});

it('stops at the tenant wallet check when the password is missing', async () => {
  await LeaseStatus.run([leaseId], root);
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
  await LeaseStatus.run([leaseId], root);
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

it('does not open a deployment prompt for an unbound claim even when setup passes', async () => {
  prepareTenantCertificate();
  vi.spyOn(deploymentBinding, 'readDeploymentBinding').mockResolvedValue({
    required: true,
    optionGpu: { name: 'NVIDIA GeForce RTX 5090 Desktop', akashModel: 'rtx5090', vramGb: 32 },
  });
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
  const prompt = vi.spyOn(LeaseStatus.prototype, 'confirmDeployment');
  const create = vi.spyOn(TenantService.prototype, 'createDeployment');
  await LeaseStatus.run([leaseId, '--sdl', file], root);
  expect(output).toContain(
    '[ ] Step 5. Create the deployment and select a bid · Bind the deployment to the claim before continuing.',
  );
  expect(prompt).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

it('rejects a changed SDL or deployment sequence before starting the Akash workflow', async () => {
  vi.spyOn(deploymentBinding, 'readDeploymentBinding').mockResolvedValue({
    required: true,
    optionGpu: { name: 'NVIDIA GeForce RTX 5090 Desktop', akashModel: 'rtx5090', vramGb: 32 },
    binding: { network: 'sandbox-2', dseq: '1234', gseq: 1, manifestHash: `0x${'a'.repeat(64)}` },
  });
  vi.spyOn(deploymentBinding, 'readBindingManifest').mockResolvedValue(`0x${'b'.repeat(64)}`);
  const create = vi.spyOn(TenantService.prototype, 'createDeployment');
  await expect(LeaseStatus.run([leaseId, '--dseq', '1235'], root)).rejects.toThrow(
    'The claim is bound to deployment 1234.',
  );
  await expect(LeaseStatus.run([leaseId], root)).rejects.toThrow(
    'The SDL does not match the deployment bound to this claim.',
  );
  expect(create).not.toHaveBeenCalled();
  expect(sdk.getLatestBlock).not.toHaveBeenCalled();
});

it('blocks readiness and creates no deployment when the confirmation is declined', async () => {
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
  const create = vi.spyOn(TenantService.prototype, 'createDeployment');
  const prompt = vi.spyOn(LeaseStatus.prototype, 'confirmDeployment').mockResolvedValue(false);

  await LeaseStatus.run([leaseId, '--sdl', file], root);

  expect(output).toContain(
    '[✓] Step 4. Verify the workload and funds · SDL valid · minimum deposit 500000uact covered · AKT available for fees',
  );
  expect(output).toContain(
    '[ ] Step 5. Create the deployment and select a bid · Ready to create the deployment. Run interactively to confirm.',
  );
  expect(output).toContain('[ ] Step 6. Send the same SDL and check readiness · Blocked by Step 5');
  expect(deployment).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(prompt).toHaveBeenCalledWith(expect.stringContaining('500000uact deposit'));
  await expect(readLeaseDeployment(leaseId)).resolves.toBeUndefined();
});

it('creates and leases after confirmation, then resumes the same lease if manifest upload fails', async () => {
  prepareTenantCertificate();
  const file = join(directory, 'ssh.yaml');
  await initSDL(file);
  const sdl = await loadSDL(file);
  sdk.getParams.mockResolvedValue({
    params: { minDeposits: [{ denom: 'uact', amount: '500000' }] },
  });
  sdk.getAllBalances.mockResolvedValue({
    balances: [
      { denom: 'uact', amount: '500000' },
      { denom: 'uakt', amount: '1000' },
    ],
  });
  const prompt = vi.spyOn(LeaseStatus.prototype, 'confirmDeployment').mockResolvedValue(true);
  vi.spyOn(TenantService.prototype, 'owner').mockResolvedValue(tenant);
  let created: string | undefined;
  const create = vi
    .spyOn(TenantService.prototype, 'createDeployment')
    .mockImplementation(async (_file, dseq) => {
      expect(await readLeaseDeployment(leaseId)).toMatchObject({ dseq, file });
      expect(prompt).toHaveBeenCalledOnce();
      created = dseq;
      return { owner: tenant, dseq, transactionHash: 'created', code: 0 };
    });
  vi.spyOn(TenantService.prototype, 'deployment').mockImplementation(async (_owner, dseq) => {
    expect(dseq).toBe(created);
    return {
      deployment: { state: 1, hash: sdl.hash },
      groups: [{ id: { gseq: 1 } }, { id: { gseq: 2 } }],
    } as Awaited<ReturnType<TenantService['deployment']>>;
  });
  const leased = new Set<number>();
  vi.spyOn(TenantService.prototype, 'leases').mockImplementation(
    async (_owner, _dseq, selection) =>
      ({
        leases: Array.from(leased)
          .filter((gseq) => !selection?.gseq || gseq === selection.gseq)
          .map((gseq) => ({ lease: { id: { provider, gseq, oseq: 1 } } })),
      }) as Awaited<ReturnType<TenantService['leases']>>,
  );
  vi.spyOn(TenantService.prototype, 'bids').mockImplementation(
    async (_owner, _dseq, selection) =>
      ({
        bids: [{ bid: { id: { provider, gseq: selection?.gseq, oseq: 1, bseq: 1 } } }],
      }) as Awaited<ReturnType<TenantService['bids']>>,
  );
  const lease = vi
    .spyOn(TenantService.prototype, 'createLease')
    .mockImplementation(async (_dseq, selection) => {
      leased.add(selection.gseq!);
      return { transactionHash: 'leased', code: 0 };
    });
  const manifest = vi
    .spyOn(ProviderClient.prototype, 'manifest')
    .mockRejectedValueOnce(new Error('Upload lost'))
    .mockImplementation(async () => {
      expect([...leased]).toEqual([1, 2]);
      return {};
    });
  vi.spyOn(ProviderClient.prototype, 'status')
    .mockRejectedValueOnce(new Error('Provider HTTP 404: no manifest'))
    .mockResolvedValue({ services: { ssh: { available: 1, total: 1 } } });

  await expect(LeaseStatus.run([leaseId, '--sdl', file], root)).rejects.toThrow('Upload lost');
  expect(leased.size).toBe(2);
  expect(manifest).toHaveBeenCalledOnce();
  await LeaseStatus.run([leaseId], root);

  expect(prompt).toHaveBeenCalledTimes(2);
  expect(prompt).toHaveBeenLastCalledWith(expect.stringContaining(`Resume deployment ${created}`));
  expect(create).toHaveBeenCalledOnce();
  expect(lease).toHaveBeenCalledTimes(2);
  expect(manifest).toHaveBeenCalledTimes(3);
  expect(output).toContain(
    `[✓] Step 6. Send the same SDL and check readiness · Provider reports the workloads for deployment ${created} ready`,
  );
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
    leases: [1, 2].map((gseq) => ({
      lease: { id: { provider, gseq, oseq: 1 }, createdAt: BigInt(gseq + 50) },
    })),
  } as Awaited<ReturnType<TenantService['leases']>>);
  const status = vi.spyOn(ProviderClient.prototype, 'status').mockResolvedValue({
    services: { ssh: { available: 1, total: 1 } },
  });

  await LeaseStatus.run([leaseId, '--sdl', file, '--dseq', '1234'], root);

  expect(deployment).toHaveBeenCalledExactlyOnceWith(tenant, '1234');
  expect(leases).toHaveBeenCalledExactlyOnceWith(tenant, '1234', { provider });
  expect(status.mock.calls).toEqual([
    ['1234', { provider, gseq: 1, oseq: 1 }],
    ['1234', { provider, gseq: 2, oseq: 1 }],
  ]);
  expect(output).toContain(
    '[✓] Step 6. Send the same SDL and check readiness · Provider reports the workloads for deployment 1234 ready',
  );
  expect(sdk.getBlockByHeight).toHaveBeenCalledExactlyOnceWith({ height: 52n });
  expect(output).toContain(
    'Runtime Running · Deployment 1234 · Lease active since 1970-01-01T00:05:00.000Z · Scheduled end 1970-01-01T01:00:00.000Z',
  );
  expect(sdk.getAllBalances).not.toHaveBeenCalled();
});

it('blocks later provider checks if Kubernetes is unavailable', async () => {
  await saveLease(providerEvm);
  await LeaseStatus.run([leaseId], root);
  expect(output).toContain(`Lease ${leaseId} · provider`);
  expect(output).toContain(`[✓] Akash provider address recorded · ${provider}`);
  expect(output).toContain(
    '[✗] Step 1. Configure the Kubernetes cluster on the provider PC · kubectl is unavailable on this machine.',
  );
  expect(output).toContain(
    '[ ] Step 2. Prepare Kubernetes and install the Akash operators · Blocked by Step 1',
  );
  expect(output).toContain('[ ] Step 7. Expose provider API · Blocked by Step 1');
  expect(output).toContain(
    'Runtime Unverified · Pass --dseq with the tenant’s deployment sequence',
  );
  expect(output.join('\n')).not.toContain('Tenant wallet ready');
  expect(kubectl).toHaveBeenCalledOnce();
  expect(sdk.getLatestBlock).not.toHaveBeenCalled();
});

it.each([true, false])(
  'checks local provider workloads for the selected lease (ready=%s)',
  async (ready) => {
    await saveLease(providerEvm);
    const deployment = vi.spyOn(TenantService.prototype, 'deployment').mockResolvedValue({
      deployment: { state: 1 },
      groups: [{ id: { gseq: 1 } }],
    } as Awaited<ReturnType<TenantService['deployment']>>);
    const leases = vi.spyOn(TenantService.prototype, 'leases').mockResolvedValue({
      leases: [
        {
          lease: { id: { owner: tenant, provider, dseq: 1234n, gseq: 1, oseq: 2 }, createdAt: 50n },
        },
      ],
    } as Awaited<ReturnType<TenantService['leases']>>);
    kubectl.mockImplementation(async (_command: string, args: string[]) => {
      if (args.includes('manifests'))
        return {
          stdout: JSON.stringify({
            items: [
              {
                metadata: { name: 'lease-runtime-test' },
                spec: { group: { services: [{ name: 'ssh' }, { name: 'compute' }] } },
              },
            ],
          }),
        };
      if (args.includes('deployments,statefulsets'))
        return {
          stdout: JSON.stringify({
            items: (ready ? ['ssh', 'compute'] : ['ssh']).map((name) => ({
              metadata: { labels: { 'akash.network/manifest-service': name }, generation: 1 },
              spec: { replicas: 1 },
              status: { observedGeneration: 1, availableReplicas: 1 },
            })),
          }),
        };
      throw new Error('Provider checklist is unavailable in this test');
    });

    await LeaseStatus.run([leaseId, '--dseq', '1234'], root);

    expect(deployment).toHaveBeenCalledExactlyOnceWith(tenant, '1234');
    expect(leases).toHaveBeenCalledExactlyOnceWith(tenant, '1234', { provider });
    expect(
      kubectl.mock.calls.some(([, args]) =>
        args.includes(
          `akash.network/lease.id.owner=${tenant},akash.network/lease.id.provider=${provider},akash.network/lease.id.dseq=1234,akash.network/lease.id.gseq=1,akash.network/lease.id.oseq=2`,
        ),
      ),
    ).toBe(true);
    expect(output).toContain(
      ready
        ? 'Runtime Running · Deployment 1234 · Lease active since 1970-01-01T00:05:00.000Z · Scheduled end 1970-01-01T01:00:00.000Z'
        : 'Runtime Waiting · Deployment 1234 · Workload for group 1 is not ready',
    );
  },
);

async function prepareProviderLease() {
  await saveLease(providerEvm);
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
  await prepareProviderLease();
  kubectl.mockImplementation(async (_command: string, args: string[]) => {
    if (args.includes('nodes')) return { stdout: readyNodes };
    if (args.includes('statefulset/akash-provider')) throw new Error('rollout timed out');
    return {
      stdout: args.includes('logs') ? 'failed to decrypt private key: EOF\nprivate log data' : '',
    };
  });

  await LeaseStatus.run([leaseId], root);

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
  await prepareProviderLease();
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
  await LeaseStatus.run([leaseId], root);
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
  await LeaseStatus.run([leaseId], root);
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
  await LeaseStatus.run([leaseId], root);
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
    await LeaseStatus.run([leaseId], root);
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
