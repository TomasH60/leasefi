import { createPublicClient, http, isAddressEqual, parseAbi, type Address } from 'viem';

const registryAbi = parseAbi([
  'function optionCount() view returns (uint256)',
  'function options(uint256 index) view returns (address)',
]);
const marketAbi = parseAbi([
  'event OptionExercised(uint256 indexed claimId, uint256 indexed tokenId, address indexed exerciser, address provider)',
  'function claims(uint256 claimId) view returns (address exerciser, address provider, uint256 tokenId, uint256 positionId, uint256 strike, string akashTenantAddress, string akashProviderAddress)',
  'function slotStart(uint256 tokenId) view returns (uint256)',
  'function slotEnd(uint256 tokenId) view returns (uint256)',
  'function deliveryConfirmed(uint256 claimId) view returns (bool)',
]);

export async function listOptionClaims(rpc: string, registry: Address, wallet: Address) {
  const client = createPublicClient({ transport: http(rpc, { timeout: 15_000 }) });
  const [chainId, blockNumber] = await Promise.all([client.getChainId(), client.getBlockNumber()]);
  if (!(await client.getCode({ address: registry, blockNumber }))) {
    throw new Error(`No options registry contract at ${registry} on EVM chain ${chainId}.`);
  }
  const registryRead = { address: registry, abi: registryAbi, blockNumber } as const;
  const claims = [];
  const count = await client.readContract({ ...registryRead, functionName: 'optionCount' });
  for (let index = 0n; index < count; ++index) {
    const market = await client.readContract({
      ...registryRead,
      functionName: 'options',
      args: [index],
    });
    const events = await client.getContractEvents({
      address: market,
      abi: marketAbi,
      eventName: 'OptionExercised',
      fromBlock: 0n,
      toBlock: blockNumber,
      strict: true,
    });
    const marketRead = { address: market, abi: marketAbi, blockNumber } as const;
    for (const { args, transactionHash } of events) {
      const { claimId } = args;
      if (!isAddressEqual(args.exerciser, wallet) && !isAddressEqual(args.provider, wallet)) {
        continue;
      }

      const [
        exerciser,
        provider,
        tokenId,
        positionId,
        strike,
        akashTenantAddress,
        akashProviderAddress,
      ] = await client.readContract({ ...marketRead, functionName: 'claims', args: [claimId] });
      claims.push({
        market,
        claimId,
        exerciseTxHash: transactionHash,
        claim: {
          exerciser,
          provider,
          tokenId,
          positionId,
          strike,
          akashTenantAddress,
          akashProviderAddress,
        },
      });
    }
  }
  return { chainId, blockNumber, registry, wallet, claims };
}

export async function readClaimDelivery(
  rpc: string,
  blockNumber: bigint,
  { market, claimId, claim }: Awaited<ReturnType<typeof listOptionClaims>>['claims'][number],
) {
  const client = createPublicClient({ transport: http(rpc, { timeout: 15_000 }) });
  const marketRead = { address: market, abi: marketAbi, blockNumber } as const;
  const [slotStart, slotEnd, deliveryConfirmed] = await Promise.all([
    client.readContract({ ...marketRead, functionName: 'slotStart', args: [claim.tokenId] }),
    client.readContract({ ...marketRead, functionName: 'slotEnd', args: [claim.tokenId] }),
    client.readContract({ ...marketRead, functionName: 'deliveryConfirmed', args: [claimId] }),
  ]);
  return { slotStart, slotEnd, deliveryConfirmed };
}
