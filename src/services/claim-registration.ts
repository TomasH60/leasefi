import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { formatUnits, isAddressEqual, parseUnits, type Address } from 'viem';
import { dataDirectory, json } from './config-service.js';
import { readClaimDelivery, type listOptionClaims } from './options-claims-service.js';

type Claims = Awaited<ReturnType<typeof listOptionClaims>>;
const leaseIdPattern = /^[0-9a-f]{64}$/;
export const leaseRoles = ['tenant', 'provider'] as const;
type LeaseRole = (typeof leaseRoles)[number];

function claimRoles(
  wallet: Address,
  claim: { exerciser: Address; provider: Address },
): LeaseRole[] {
  const roles: LeaseRole[] = [];
  if (isAddressEqual(claim.exerciser, wallet)) roles.push('tenant');
  if (isAddressEqual(claim.provider, wallet)) roles.push('provider');
  return roles;
}

function leaseRole(record: SavedClaimRegistration): LeaseRole {
  if (record.role) return record.role;
  // Older registrations used the tenant checklist for a wallet that matched both roles.
  const [role] = claimRoles(record.wallet, record.claim);
  if (!role) throw new Error(`The wallet on lease ${record.id} does not match the saved claim.`);
  return role;
}

function duplicateClaimError(
  previous: SavedClaimRegistration,
  claimId: bigint,
  exerciseTxHash: string,
) {
  if (previous.exerciseTxHash !== exerciseTxHash) {
    return new Error(
      `Local registration at ${claimRegistrationPath(previous.id)} refers to a different exercise transaction.`,
    );
  }
  return new Error(
    `Claim #${claimId} is already registered for this wallet as ${leaseRole(previous)}. View the existing lease with cop lease status ${previous.id}`,
  );
}

export async function registerClaim(
  rpc: string,
  { chainId, blockNumber, registry, wallet, claims }: Claims,
  claimId: bigint,
  requestedRole?: LeaseRole,
) {
  const matches = claims.filter((claim) => claim.claimId === claimId);
  if (matches.length > 1) {
    throw new Error(
      'Claim ID matches multiple markets. Use a registry with registry-wide claim IDs.',
    );
  }
  const match = matches[0];
  if (!match) throw new Error('No matching claim for this wallet in the configured registry.');
  const { market, exerciseTxHash, claim } = match;
  const roles = claimRoles(wallet, claim);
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
  if (legacy && leaseRole(legacy) === role)
    throw duplicateClaimError(legacy, claimId, exerciseTxHash);

  const { slotStart, slotEnd, deliveryConfirmed } = await readClaimDelivery(
    rpc,
    blockNumber,
    match,
  );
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
    market,
    claimId,
    exerciseTxHash,
    roles,
    slotStart,
    slotEnd,
    deliveryConfirmed,
    ...(claim.akashRateScaled === undefined
      ? {}
      : { akashRateUactPerBlock: formatUnits(claim.akashRateScaled, 6) }),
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
    return { created: true, leaseId: id, path, record };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const previous = await readClaimRegistration(id);
    throw duplicateClaimError(previous, claimId, exerciseTxHash);
  } finally {
    await rm(temporary, { force: true });
  }
}

interface RegistrationFields {
  id: string;
  role?: LeaseRole;
  registeredAt: string;
  chainId: number;
  observedAtBlock?: string;
  registry: Address;
  wallet: Address;
}

interface LeaseMetadata {
  claimId: string;
  market: Address;
  exerciseTxHash: string;
  roles?: LeaseRole[];
  slotStart: string;
  slotEnd: string;
  deliveryConfirmed: boolean;
  akashRateUactPerBlock?: string;
}

interface SavedClaim {
  exerciser: Address;
  provider: Address;
  tokenId: string;
  positionId: string;
  strike?: string;
  akashTenantAddress: string;
  akashProviderAddress?: string;
  akashRateScaled?: string;
}

type SavedClaimRegistration = RegistrationFields & LeaseMetadata & { claim: SavedClaim };
type LegacyClaimRegistration = RegistrationFields & {
  claim: SavedClaim & LeaseMetadata & { strikeUsdcBaseUnits?: string };
};
type StoredClaimRegistration = SavedClaimRegistration | LegacyClaimRegistration;

function claimRegistrationPath(leaseId: string) {
  if (!leaseIdPattern.test(leaseId)) {
    throw new Error('Enter the local lease ID returned by cop claim register.');
  }
  return join(dataDirectory(), 'claims', `${leaseId}.json`);
}

function leaseNotFound(leaseId: string, cause?: unknown) {
  return new Error(`Local lease ${leaseId} was not found in this COP profile.`, { cause });
}

async function readSavedClaimRegistration(
  leaseId: string,
): Promise<SavedClaimRegistration | undefined> {
  const path = claimRegistrationPath(leaseId);
  let record: StoredClaimRegistration;
  try {
    record = JSON.parse(await readFile(path, 'utf8')) as StoredClaimRegistration;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if ('claimId' in record) return record;

  const { claim, ...registration } = record;
  const {
    claimId,
    market,
    exerciseTxHash,
    roles,
    slotStart,
    slotEnd,
    deliveryConfirmed,
    akashRateUactPerBlock,
    strikeUsdcBaseUnits,
    ...terms
  } = claim;
  return {
    ...registration,
    claimId,
    market,
    exerciseTxHash,
    ...(roles === undefined ? {} : { roles }),
    slotStart,
    slotEnd,
    deliveryConfirmed,
    ...(akashRateUactPerBlock === undefined ? {} : { akashRateUactPerBlock }),
    claim: {
      ...terms,
      ...(terms.strike === undefined && strikeUsdcBaseUnits !== undefined
        ? { strike: strikeUsdcBaseUnits }
        : {}),
      ...(terms.akashRateScaled === undefined && akashRateUactPerBlock !== undefined
        ? { akashRateScaled: parseUnits(akashRateUactPerBlock, 6).toString() }
        : {}),
    },
  };
}

export async function readClaimRegistration(leaseId: string) {
  const record = await readSavedClaimRegistration(leaseId);
  if (!record) throw leaseNotFound(leaseId);
  return { ...record, role: leaseRole(record) };
}

export async function removeClaimRegistration(leaseId: string): Promise<void> {
  const path = claimRegistrationPath(leaseId);
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw leaseNotFound(leaseId, error);
    throw error;
  }
  await rm(join(dataDirectory(), 'binding-plans', leaseId + '.json'), { force: true });
}

export async function listClaimRegistrations() {
  const directory = join(dataDirectory(), 'claims');
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    },
  );
  const leases = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const leaseId = entry.name.slice(0, -5);
    if (!leaseIdPattern.test(leaseId)) continue;
    const record = await readSavedClaimRegistration(leaseId);
    if (!record) continue;
    leases.push({
      leaseId,
      role: leaseRole(record),
      registeredAt: record.registeredAt,
      chainId: record.chainId,
      observedAtBlock: record.observedAtBlock,
      registry: record.registry,
      wallet: record.wallet,
      claimId: record.claimId,
      market: record.market,
      exerciseTxHash: record.exerciseTxHash,
      roles: record.roles,
      slotStart: record.slotStart,
      slotEnd: record.slotEnd,
      deliveryConfirmed: record.deliveryConfirmed,
      akashRateUactPerBlock: record.akashRateUactPerBlock,
      claim: record.claim,
    });
  }
  return leases.sort(
    (a, b) => b.registeredAt.localeCompare(a.registeredAt) || a.leaseId.localeCompare(b.leaseId),
  );
}
