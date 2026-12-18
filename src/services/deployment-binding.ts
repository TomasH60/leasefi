import { randomInt } from 'node:crypto';
import { createPublicClient, fromHex, http, isAddressEqual, parseAbi, toHex, zeroHash } from 'viem';
import { readConfig } from './config-service.js';
import { readClaimRegistration } from './claim-registration.js';
import { loadSDL } from './sdl-service.js';
import { sequence } from './tenant-service.js';

const registryAbi = parseAbi(['function claimMarket(uint256 claimId) view returns (address)']);
const abi = parseAbi([
  'function marketVersion() view returns (uint256)',
  'function gpuModel() view returns (string)',
  'function gpuVramGb() view returns (uint16)',
  'function deploymentBindings(uint256 claimId) view returns (bytes32 network, uint64 dseq, uint32 gseq, bytes32 manifestHash)',
]);

type Registration = Awaited<ReturnType<typeof readClaimRegistration>>;
type OptionGpu = { name: string; akashModel: string; vramGb: number };

export function newDeploymentSequence() {
  return (BigInt(Date.now()) * 1_000_000n + BigInt(randomInt(1_000_000))).toString();
}

export async function readBindingManifest(file: string, optionGpu: OptionGpu) {
  const { hash, groupSpecs } = await loadSDL(file);
  const [group] = groupSpecs;
  if (!group || groupSpecs.length !== 1)
    throw new Error('A claim requires exactly one Akash placement group.');
  const expectedGpu = `vendor/nvidia/model/${optionGpu.akashModel}/ram/${optionGpu.vramGb}Gi`;
  let gpus = 0n;
  for (const { count, resource } of group.resources) {
    const gpu = resource?.gpu;
    const units = gpu?.units?.val ?? 0n;
    gpus += BigInt(count) * units;
    if (units > 0n) {
      const models = gpu?.attributes.filter(({ key }) => key.startsWith('vendor/')) ?? [];
      const requestedGpu = models[0]?.key.replace(/\/interface\/[^/]+$/, '');
      if (models.length !== 1 || requestedGpu !== expectedGpu)
        throw new Error(
          `The option requires ${optionGpu.name} with ${optionGpu.vramGb} GiB of VRAM.`,
        );
    }
  }
  if (gpus !== 1n) throw new Error('The option requires exactly one GPU across all replicas.');
  const manifestHash = toHex(hash);
  if (hash.length !== 32 || manifestHash === zeroHash)
    throw new Error('Invalid Akash manifest hash.');
  return manifestHash;
}

export async function readDeploymentBinding(record: Registration) {
  if (!record.claim.akashRateScaled) return { required: false } as const;
  const { evmRpc } = await readConfig();
  if (!evmRpc) throw new Error('Set evm.rpc to read the claim’s deployment binding.');
  const client = createPublicClient({ transport: http(evmRpc, { timeout: 15_000 }) });
  if ((await client.getChainId()) !== record.chainId)
    throw new Error('The configured EVM RPC is on a different chain than the saved claim.');
  const contract = { address: record.market, abi } as const;
  const version = await client.readContract({ ...contract, functionName: 'marketVersion' });
  if (version < 12n) return { required: false } as const;
  const [[network, dseq, gseq, manifestHash], name, vramGb, market] = await Promise.all([
    client.readContract({
      ...contract,
      functionName: 'deploymentBindings',
      args: [BigInt(record.claimId)],
    }),
    client.readContract({ ...contract, functionName: 'gpuModel' }),
    client.readContract({ ...contract, functionName: 'gpuVramGb' }),
    client.readContract({
      address: record.registry,
      abi: registryAbi,
      functionName: 'claimMarket',
      args: [BigInt(record.claimId)],
    }),
  ]);
  if (!isAddressEqual(market, record.market))
    throw new Error('The saved market does not match the registry for this claim.');
  const model = /^NVIDIA GeForce RTX ([0-9]+) Desktop$/.exec(name);
  if (!model || vramGb === 0)
    throw new Error(`The option GPU profile cannot be mapped to an Akash model: ${name}.`);
  const optionGpu = { name, akashModel: `rtx${model[1]}`, vramGb };
  if (dseq === 0n) return { required: true, optionGpu } as const;
  return {
    required: true,
    optionGpu,
    binding: {
      network: fromHex(network, 'string').replace(/\0+$/, ''),
      dseq: dseq.toString(),
      gseq,
      manifestHash,
    },
  } as const;
}

export async function deploymentBindingPlan(leaseId: string, file: string, requestedDseq?: string) {
  const { plan } = await checkBindingPlan(
    await readClaimRegistration(leaseId),
    file,
    requestedDseq,
  );
  return plan;
}

export async function checkBindingPlan(record: Registration, file: string, requestedDseq?: string) {
  if (record.role !== 'tenant') throw new Error('Prepare the binding with the tenant’s lease ID.');
  const state = await readDeploymentBinding(record);
  if (!state.required) throw new Error('This option market does not support deployment binding.');
  const { network } = await readConfig();
  if (!/^[a-zA-Z0-9._-]{1,31}$/.test(network))
    throw new Error('Invalid Akash network ID for binding.');
  const manifestHash = await readBindingManifest(file, state.optionGpu);
  const binding = state.binding;
  const dseq = sequence(requestedDseq ?? binding?.dseq ?? newDeploymentSequence()).toString();
  if (
    binding &&
    (binding.dseq !== dseq ||
      binding.network !== network ||
      binding.gseq !== 1 ||
      binding.manifestHash !== manifestHash)
  )
    throw new Error('This claim is already bound to another deployment or manifest.');
  return {
    alreadyBound: Boolean(binding),
    plan: {
      chainId: record.chainId,
      market: record.market,
      claimId: record.claimId,
      network,
      dseq,
      gseq: 1,
      manifestHash,
    },
  };
}
