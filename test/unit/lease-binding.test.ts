import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bindLease, prepareLeaseBinding } from '../../src/services/lease-binding.js';

const { createSigner, check, readBinding } = vi.hoisted(() => ({
  createSigner: vi.fn(),
  check: vi.fn(),
  readBinding: vi.fn(),
}));
const wallet = '0x1111111111111111111111111111111111111111';
const binding = { network: 'sandbox-2', dseq: '42', gseq: 1, manifestHash: '0x' + 'ab'.repeat(32) };
const plan = {
  ...binding,
  chainId: 31337,
  market: '0x2222222222222222222222222222222222222222',
  claimId: '4',
};
const simulateContract = vi.fn();
const writeContract = vi.fn();
const confirm = vi.fn();
let dir: string;
vi.mock('../../src/services/config-service.js', () => ({
  dataDirectory: () => dir,
  readConfig: async () => ({ evmRpc: 'http://localhost' }),
}));
vi.mock('../../src/services/claim-registration.js', () => ({
  readClaimRegistration: async () => ({ exerciseTxHash: '0xabc', claim: { exerciser: wallet } }),
}));
vi.mock('../../src/services/evm-signer.js', () => ({ createEvmSigner: createSigner }));
vi.mock('../../src/services/deployment-binding.js', () => ({
  checkBindingPlan: check,
  readDeploymentBinding: readBinding,
}));

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv('COP_EVM_PRIVATE_KEY', 'mock-key');
  dir = await mkdtemp(join(tmpdir(), 'cop-bind-'));
  confirm.mockResolvedValue(true);
  check.mockResolvedValue({ plan, alreadyBound: false });
  readBinding.mockResolvedValue({ binding });
  simulateContract.mockResolvedValue({ request: { foo: 1 } });
  writeContract.mockResolvedValue('0x123');
  createSigner.mockResolvedValue({
    address: wallet,
    signer: { chain: { id: 31337 }, account: wallet, writeContract },
    publicClient: {
      simulateContract,
      waitForTransactionReceipt: async () => ({ status: 'success', transactionHash: '0x123' }),
    },
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it('requires preparation and rejects a changed manifest before signing', async () => {
  await expect(bindLease('id', confirm)).rejects.toThrow('lease prepare');
  await prepareLeaseBinding('id', 'gpu.yaml');
  check.mockResolvedValue({ plan: { ...plan, manifestHash: '0xdifferent' } });
  await expect(bindLease('id', confirm)).rejects.toThrow('changed');
  expect(createSigner).not.toHaveBeenCalled();
});
it('does not use a key on cancellation or when already bound', async () => {
  await prepareLeaseBinding('id', 'gpu.yaml');
  confirm.mockResolvedValue(false);
  await expect(bindLease('id', confirm)).rejects.toThrow('cancelled');
  check.mockResolvedValue({ plan, alreadyBound: true });
  await expect(bindLease('id', confirm)).resolves.toMatchObject({ status: 'already-bound' });
  expect(createSigner).not.toHaveBeenCalled();
});
it('rejects a different signer before simulation', async () => {
  await prepareLeaseBinding('id', 'gpu.yaml');
  createSigner.mockResolvedValue({ address: plan.market, signer: { chain: { id: 31337 } } });
  await expect(bindLease('id', confirm)).rejects.toThrow('signer');
  expect(simulateContract).not.toHaveBeenCalled();
});
it('simulates and submits the prepared deployment and verifies the result', async () => {
  await prepareLeaseBinding('id', 'gpu.yaml');
  await expect(bindLease('id', confirm)).resolves.toMatchObject({
    status: 'bound',
    transactionHash: '0x123',
  });
  expect(simulateContract).toHaveBeenCalledWith(
    expect.objectContaining({
      address: plan.market,
      functionName: 'bindDeployment',
      args: [4n, expect.any(String), 42n, 1, binding.manifestHash],
    }),
  );
  expect(writeContract).toHaveBeenCalledTimes(1);
  expect(readBinding).toHaveBeenCalledOnce();
});
