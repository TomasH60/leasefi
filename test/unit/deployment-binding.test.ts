import { beforeEach, expect, it, vi } from 'vitest';
import { deploymentBindingPlan } from '../../src/services/deployment-binding.js';

const market = '0x1111111111111111111111111111111111111111';
const registry = '0x2222222222222222222222222222222222222222';
const { readContract, loadSDL } = vi.hoisted(() => ({ readContract: vi.fn(), loadSDL: vi.fn() }));

vi.mock('viem', async (original) => ({
  ...(await original<typeof import('viem')>()),
  createPublicClient: () => ({ getChainId: async () => 1, readContract }),
}));
vi.mock('../../src/services/config-service.js', () => ({
  readConfig: async () => ({ network: 'akashnet-2', evmRpc: 'http://localhost' }),
}));
vi.mock('../../src/services/claim-registration.js', () => ({
  readClaimRegistration: async () => ({
    market,
    registry,
    claimId: '5',
    chainId: 1,
    role: 'tenant',
    claim: { akashRateScaled: '100' },
  }),
}));
vi.mock('../../src/services/sdl-service.js', () => ({ loadSDL }));

beforeEach(() => {
  vi.clearAllMocks();
  readContract.mockImplementation(
    ({ functionName }) =>
      ({
        marketVersion: 12n,
        deploymentBindings: ['', 0n, 0, ''],
        gpuModel: 'NVIDIA GeForce RTX 5090 Desktop',
        gpuVramGb: 32,
        claimMarket: market,
      })[functionName as string],
  );
  const gpu = { units: { val: 1n }, attributes: [{ key: 'vendor/nvidia/model/rtx5090/ram/32Gi' }] };
  loadSDL.mockResolvedValue({
    hash: new Uint8Array(32).fill(1),
    groupSpecs: [{ resources: [{ count: 1, resource: { gpu } }] }],
  });
});

it('prepares the binding only for the registered market and claim', async () => {
  await expect(deploymentBindingPlan('lease', 'gpu.yaml', '12')).resolves.toEqual({
    market,
    chainId: 1,
    claimId: '5',
    network: 'akashnet-2',
    dseq: '12',
    gseq: 1,
    manifestHash: '0x' + '01'.repeat(32),
  });
  expect(readContract).toHaveBeenCalledWith(
    expect.objectContaining({ address: registry, functionName: 'claimMarket', args: [5n] }),
  );
});

it('rejects a claim belonging to a different market before loading the SDL', async () => {
  const read = readContract.getMockImplementation()!;
  readContract.mockImplementation((request) =>
    request.functionName === 'claimMarket' ? registry : read(request),
  );
  await expect(deploymentBindingPlan('lease', 'gpu.yaml')).rejects.toThrow('saved market');
  expect(loadSDL).not.toHaveBeenCalled();
});

it('rejects an oversized deployment sequence before emitting a plan', async () => {
  await expect(deploymentBindingPlan('lease', 'gpu.yaml', '18446744073709551616')).rejects.toThrow(
    'uint64',
  );
});
