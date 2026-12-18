import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getAddress, isAddressEqual, parseAbi, stringToHex } from 'viem';
import { readCopEnv } from '../lib/profile.js';
import { readClaimRegistration } from './claim-registration.js';
import { dataDirectory, readConfig } from './config-service.js';
import { checkBindingPlan, readDeploymentBinding } from './deployment-binding.js';
import { createEvmSigner } from './evm-signer.js';

const abi = parseAbi([
  'function bindDeployment(uint256 claimId, bytes32 network, uint64 dseq, uint32 gseq, bytes32 manifestHash)',
]);
type Plan = Awaited<ReturnType<typeof checkBindingPlan>>['plan'];
type Prepared = { file: string; exerciseTxHash: string; plan: Plan };

// readClaimRegistration validates the lease ID before either filesystem operation.
function planPath(leaseId: string) {
  return join(dataDirectory(), 'binding-plans', leaseId + '.json');
}

export async function prepareLeaseBinding(leaseId: string, file: string, dseq?: string) {
  const record = await readClaimRegistration(leaseId);
  const { plan } = await checkBindingPlan(record, file, dseq);
  const saved: Prepared = { file: resolve(file), exerciseTxHash: record.exerciseTxHash, plan };
  const path = planPath(leaseId);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + '.' + randomUUID();
  try {
    await writeFile(tmp, JSON.stringify(saved), { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
  return plan;
}

export async function bindLease(leaseId: string, confirm: (plan: Plan) => Promise<boolean>) {
  const record = await readClaimRegistration(leaseId);
  const raw = await readFile(planPath(leaseId), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      throw new Error('Run cop lease prepare before binding this lease.');
    throw error;
  });
  const saved: Prepared = JSON.parse(raw);
  const { evmRpc, optionsRegistry } = await readConfig();
  if (!evmRpc) throw new Error('Set evm.rpc before binding.');
  if (optionsRegistry && !isAddressEqual(getAddress(optionsRegistry), record.registry))
    throw new Error('The configured registry differs from the saved claim.');
  const { plan, alreadyBound } = await checkBindingPlan(record, saved.file, saved.plan.dseq);
  if (saved.exerciseTxHash !== record.exerciseTxHash || !isDeepStrictEqual(plan, saved.plan))
    throw new Error('The claim, SDL or configuration changed. Run cop lease prepare again.');
  if (alreadyBound) return { status: 'already-bound', leaseId, plan };
  if (!(await confirm(plan))) throw new Error('Binding cancelled.');
  const key = readCopEnv('COP_EVM_PRIVATE_KEY');
  if (!key)
    throw new Error('Set COP_EVM_PRIVATE_KEY for the EVM account that exercised the option.');
  const { publicClient, signer, address } = await createEvmSigner(evmRpc, key);
  if (signer.chain.id !== plan.chainId || !isAddressEqual(address, record.claim.exerciser))
    throw new Error('The EVM chain or signer does not match the exercised claim.');
  const { request } = await publicClient.simulateContract({
    account: signer.account,
    address: plan.market,
    abi,
    functionName: 'bindDeployment',
    args: [
      BigInt(plan.claimId),
      stringToHex(plan.network, { size: 32 }),
      BigInt(plan.dseq),
      plan.gseq,
      plan.manifestHash,
    ],
  });
  const hash = await signer.writeContract(request);
  const receipt = await publicClient
    .waitForTransactionReceipt({ hash, timeout: 120_000 })
    .catch((cause) => {
      throw new Error(`Could not confirm ${hash}. Check the transaction before retrying.`, {
        cause,
      });
    });
  if (receipt.status !== 'success') throw new Error(`Binding transaction ${hash} reverted.`);
  const { binding } = await readDeploymentBinding(record);
  const { network, dseq, gseq, manifestHash } = plan;
  if (!isDeepStrictEqual(binding, { network, dseq, gseq, manifestHash }))
    throw new Error(`Could not verify the stored binding after ${hash}.`);
  return { status: 'bound', leaseId, transactionHash: receipt.transactionHash, plan };
}
