import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listClaimRegistrations, registerClaim } from '../../src/services/claim-registration.js';
import { readClaimDelivery } from '../../src/services/options-claims-service.js';

vi.mock('../../src/services/options-claims-service.js', () => ({ readClaimDelivery: vi.fn() }));

const registry = '0x1111111111111111111111111111111111111111';
const tenant = '0x2222222222222222222222222222222222222222';
const provider = '0x3333333333333333333333333333333333333333';
const market = '0x4444444444444444444444444444444444444444';
const exerciseTxHash = `0x${'a'.repeat(64)}` as const;
const chainId = 31337;
const rpc = 'http://127.0.0.1:8545';
let profile: string;

function claimSnapshot(
  wallet: typeof tenant | typeof provider,
  assignedProvider: typeof tenant | typeof provider = provider,
): Parameters<typeof registerClaim>[1] {
  return {
    chainId,
    blockNumber: 23n,
    registry,
    wallet,
    claims: [
      {
        market,
        claimId: 1n,
        exerciseTxHash,
        claim: {
          exerciser: tenant,
          provider: assignedProvider,
          tokenId: 0n,
          positionId: 1n,
          strike: 1000000n,
          akashTenantAddress: 'akash1tenant',
          akashProviderAddress: 'akash1provider',
        },
      },
    ],
  };
}

beforeEach(async () => {
  profile = await mkdtemp(join(tmpdir(), 'leasefi-claim-role-'));
  vi.stubEnv('LEASEFI_CONFIG_DIR', profile);
  vi.mocked(readClaimDelivery).mockResolvedValue({
    slotStart: 0n,
    slotEnd: 3600n,
    deliveryConfirmed: false,
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  await rm(profile, { recursive: true, force: true });
});

it('infers both roles from their EVM addresses and lists them with the saved orders', async () => {
  const tenantOrder = await registerClaim(rpc, claimSnapshot(tenant), 1n);
  const providerOrder = await registerClaim(rpc, claimSnapshot(provider), 1n);
  expect(tenantOrder.record.role).toBe('tenant');
  expect(providerOrder.record.role).toBe('provider');
  expect(await listClaimRegistrations()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ orderId: tenantOrder.orderId, role: 'tenant' }),
      expect.objectContaining({ orderId: providerOrder.orderId, role: 'provider' }),
    ]),
  );
  await expect(registerClaim(rpc, claimSnapshot(provider), 1n, 'tenant')).rejects.toThrow(
    'not the tenant',
  );
});

it('requires a choice for a dual-role wallet and saves each role independently', async () => {
  const snapshot = claimSnapshot(tenant, tenant);
  await expect(registerClaim(rpc, snapshot, 1n)).rejects.toThrow(
    '--role tenant or --role provider',
  );
  expect(readClaimDelivery).not.toHaveBeenCalled();
  const tenantOrder = await registerClaim(rpc, snapshot, 1n, 'tenant');
  const providerOrder = await registerClaim(rpc, snapshot, 1n, 'provider');
  expect(tenantOrder.orderId).not.toBe(providerOrder.orderId);
  await expect(registerClaim(rpc, snapshot, 1n, 'provider')).rejects.toThrow(providerOrder.orderId);
});

it('keeps a legacy order ID and detects duplicates for its inferred role', async () => {
  const id = createHash('sha256').update(`${chainId}/${registry}/1/${provider}`).digest('hex');
  const snapshot = claimSnapshot(provider);
  const directory = join(profile, 'claims');
  await mkdir(directory);
  await writeFile(
    join(directory, `${id}.json`),
    JSON.stringify({
      id,
      chainId,
      registry,
      wallet: provider,
      registeredAt: '2026-01-01T00:00:00Z',
      claim: { claimId: '1', exerciseTxHash, exerciser: tenant, provider },
    }),
  );
  await expect(registerClaim(rpc, snapshot, 1n)).rejects.toThrow(id);
  expect(await listClaimRegistrations()).toMatchObject([{ orderId: id, role: 'provider' }]);
});
