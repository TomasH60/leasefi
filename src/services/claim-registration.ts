import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isAddressEqual, type Address } from 'viem';
import { dataDirectory, json } from './config-service.js';
import { readClaimDelivery, type listOptionClaims } from './options-claims-service.js';

type Claims = Awaited<ReturnType<typeof listOptionClaims>>;
const orderIdPattern = /^[0-9a-f]{64}$/;
export const orderRoles = ['tenant', 'provider'] as const;
type OrderRole = (typeof orderRoles)[number];

function claimRoles(
  wallet: Address,
  claim: { exerciser: Address; provider: Address },
): OrderRole[] {
  const roles: OrderRole[] = [];
  if (isAddressEqual(claim.exerciser, wallet)) roles.push('tenant');
  if (isAddressEqual(claim.provider, wallet)) roles.push('provider');
  return roles;
}

function orderRole(record: SavedClaimRegistration): OrderRole {
  if (record.role) return record.role;
  // Older orders used the tenant checklist for a wallet that matched both roles.
  const [role] = claimRoles(record.wallet, record.claim);
  if (!role) throw new Error(`The wallet on order ${record.id} does not match the saved claim.`);
  return role;
}

function duplicateClaimError(
  previous: SavedClaimRegistration,
  claimId: bigint,
  exerciseTxHash: string,
) {
  if (previous.claim.exerciseTxHash !== exerciseTxHash) {
    return new Error(
      `Local registration at ${claimRegistrationPath(previous.id)} refers to a different exercise transaction.`,
    );
  }
  return new Error(
    `Claim #${claimId} is already registered for this wallet as ${orderRole(previous)}. View the existing order with leasefi order status ${previous.id}`,
  );
}

export async function registerClaim(
  rpc: string,
  { chainId, blockNumber, registry, wallet, claims }: Claims,
  claimId: bigint,
  requestedRole?: OrderRole,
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
  const roles = claimRoles(wallet, terms);
  const role = requestedRole ?? (roles.length === 1 ? roles[0] : undefined);
  if (!role) {
    if (roles.length === 0) throw new Error('The wallet does not match either role on this claim.');
    throw new Error(
      'This wallet is both tenant and provider. Pass --role tenant or --role provider.',
    );
  }
  if (!roles.includes(role)) throw new Error(`The wallet is not the ${role} on this claim.`);

  const key = `${chainId}/${registry.toLowerCase()}/${claimId}/${wallet.toLowerCase()}`;
  const legacyId = createHash('sha256').update(key).digest('hex');
  const legacy = await readSavedClaimRegistration(legacyId);
  if (legacy && orderRole(legacy) === role)
    throw duplicateClaimError(legacy, claimId, exerciseTxHash);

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
    roles,
    slotStart,
    slotEnd,
    deliveryConfirmed,
  };
  const id = createHash('sha256').update(`${key}/${role}`).digest('hex');
  const record = {
    id,
    role,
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
    const previous = await readClaimRegistration(id);
    throw duplicateClaimError(previous, claimId, exerciseTxHash);
  } finally {
    await rm(temporary, { force: true });
  }
}

interface SavedClaimRegistration {
  id: string;
  role?: OrderRole;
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

export async function readClaimRegistration(orderId: string) {
  const record = await readSavedClaimRegistration(orderId);
  if (!record) throw orderNotFound(orderId);
  return { ...record, role: orderRole(record) };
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
      role: orderRole(record),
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
