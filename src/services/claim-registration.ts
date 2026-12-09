import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isAddressEqual, type Address } from 'viem';
import { dataDirectory, json } from './config-service.js';
import { readClaimDelivery, type listOptionClaims } from './options-claims-service.js';

type Claims = Awaited<ReturnType<typeof listOptionClaims>>;
const orderIdPattern = /^[0-9a-f]{64}$/;

export async function registerClaim(
  rpc: string,
  { chainId, blockNumber, registry, wallet, claims }: Claims,
  claimId: bigint,
) {
  const matches = claims.filter((claim) => claim.claimId === claimId);
  if (matches.length > 1) {
    throw new Error(
      'Claim ID matches multiple markets. Use a registry with registry-wide claim IDs.',
    );
  }
  const match = matches[0];
  if (!match) throw new Error('No matching claim for this wallet in the configured registry.');
  const { market, exerciseTxHash, claim: terms } = match;
  const { slotStart, slotEnd, deliveryConfirmed } = await readClaimDelivery(
    rpc,
    blockNumber,
    match,
  );
  const claim = {
    ...terms,
    market,
    claimId,
    exerciseTxHash,
    roles: [
      ...(isAddressEqual(terms.exerciser, wallet) ? ['tenant'] : []),
      ...(isAddressEqual(terms.provider, wallet) ? ['provider'] : []),
    ],
    slotStart,
    slotEnd,
    deliveryConfirmed,
  };
  const id = createHash('sha256')
    .update(`${chainId}/${registry.toLowerCase()}/${claim.claimId}/${wallet.toLowerCase()}`)
    .digest('hex');
  const record = {
    id,
    status: 'registered',
    registeredAt: new Date().toISOString(),
    chainId,
    observedAtBlock: blockNumber,
    registry,
    wallet,
    claim,
  };
  const directory = join(dataDirectory(), 'claims');
  const path = join(directory, `${id}.json`);
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(temporary, `${json(record)}\n`, { flag: 'wx', mode: 0o600 });
  try {
    // Publish the complete record once. A repeated registration cannot overwrite local progress.
    await link(temporary, path);
    return { created: true, orderId: id, path, record };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const previous = JSON.parse(await readFile(path, 'utf8')) as typeof record;
    if (previous.claim.exerciseTxHash !== claim.exerciseTxHash) {
      throw new Error(`Local registration at ${path} refers to a different exercise transaction.`, {
        cause: error,
      });
    }
    throw new Error(
      `Claim #${claimId} is already registered for this wallet. View the existing order with leasefi order status ${id}`,
      { cause: error },
    );
  } finally {
    await rm(temporary, { force: true });
  }
}

interface SavedClaimRegistration {
  id: string;
  registeredAt: string;
  chainId: number;
  registry: Address;
  wallet: Address;
  claim: {
    claimId: string;
    market: Address;
    exerciseTxHash: string;
    exerciser: Address;
    provider: Address;
    tokenId: string;
    positionId: string;
    strike?: string;
    strikeUsdcBaseUnits?: string;
    akashTenantAddress: string;
    akashProviderAddress?: string;
    slotStart: string;
    slotEnd: string;
    deliveryConfirmed: boolean;
  };
}

export function savedClaimFields(claim: SavedClaimRegistration['claim']) {
  return {
    exerciser: claim.exerciser,
    provider: claim.provider,
    tokenId: claim.tokenId,
    positionId: claim.positionId,
    strike: claim.strike ?? claim.strikeUsdcBaseUnits,
    akashTenantAddress: claim.akashTenantAddress,
    akashProviderAddress: claim.akashProviderAddress,
  };
}

function claimRegistrationPath(orderId: string) {
  if (!orderIdPattern.test(orderId)) {
    throw new Error('Enter the local order ID returned by leasefi claim register.');
  }
  return join(dataDirectory(), 'claims', `${orderId}.json`);
}

function orderNotFound(orderId: string, cause?: unknown) {
  return new Error(`Local order ${orderId} was not found in this LeaseFi profile.`, { cause });
}

async function readSavedClaimRegistration(
  orderId: string,
): Promise<SavedClaimRegistration | undefined> {
  const path = claimRegistrationPath(orderId);
  try {
    return JSON.parse(await readFile(path, 'utf8')) as SavedClaimRegistration;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function readClaimRegistration(orderId: string): Promise<SavedClaimRegistration> {
  const record = await readSavedClaimRegistration(orderId);
  if (!record) throw orderNotFound(orderId);
  return record;
}

export async function removeClaimRegistration(orderId: string): Promise<void> {
  const path = claimRegistrationPath(orderId);
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw orderNotFound(orderId, error);
    throw error;
  }
}

export async function listClaimRegistrations() {
  const directory = join(dataDirectory(), 'claims');
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    },
  );
  const orders = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const orderId = entry.name.slice(0, -5);
    if (!orderIdPattern.test(orderId)) continue;
    const record = await readSavedClaimRegistration(orderId);
    if (!record) continue;
    orders.push({
      orderId,
      registeredAt: record.registeredAt,
      chainId: record.chainId,
      registry: record.registry,
      wallet: record.wallet,
      claimId: record.claim.claimId,
      market: record.claim.market,
      slotStart: record.claim.slotStart,
      slotEnd: record.claim.slotEnd,
      deliveryConfirmed: record.claim.deliveryConfirmed,
      claim: savedClaimFields(record.claim),
    });
  }
  return orders.sort(
    (a, b) => b.registeredAt.localeCompare(a.registeredAt) || a.orderId.localeCompare(b.orderId),
  );
}
