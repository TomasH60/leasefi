import { Flags } from '@oclif/core';
import { getAddress, isAddress, maxUint256 } from 'viem';
import { readConfig } from '../services/config-service.js';

export const claimsFlags = {
  'evm-rpc': Flags.string({ description: 'EVM RPC URL for compute option reads' }),
  registry: Flags.string({ description: 'Compute option registry address' }),
};

export async function readClaimsConnection(flags: {
  'evm-rpc'?: string | undefined;
  registry?: string | undefined;
}) {
  const { evmRpc, optionsRegistry } = await readConfig({
    ...(flags['evm-rpc'] === undefined ? {} : { evmRpc: flags['evm-rpc'] }),
    ...(flags.registry === undefined ? {} : { optionsRegistry: flags.registry }),
  });
  if (!evmRpc) throw new Error('Set evm.rpc with leasefi config set or pass --evm-rpc.');
  if (!optionsRegistry) {
    throw new Error('Set evm.optionsRegistry with leasefi config set or pass --registry.');
  }
  return { rpc: evmRpc, registry: getAddress(optionsRegistry) };
}

export function parseClaimReference(wallet: string, value: string) {
  if (!isAddress(wallet)) throw new Error('Enter a valid EVM wallet address.');
  if (!/^[0-9]+$/.test(value)) throw new Error('Claim ID must be a positive uint256 integer.');
  const claimId = BigInt(value);
  if (claimId === 0n || claimId > maxUint256) {
    throw new Error('Claim ID must be a positive uint256 integer.');
  }
  return { wallet: getAddress(wallet), claimId };
}
