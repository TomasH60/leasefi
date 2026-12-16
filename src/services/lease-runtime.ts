import { readConfig } from './config-service.js';
import { providerWorkloadReady } from './provider-lease-checks.js';
import { TenantService } from './tenant-service.js';

export interface LeaseRuntime {
  state: 'running' | 'stopped' | 'waiting' | 'unverified';
  detail?: string;
  leaseStart?: string;
}

export async function runningLease(
  tenant: TenantService,
  leaseHeights: bigint[],
): Promise<LeaseRuntime> {
  const height = leaseHeights.reduce((latest, value) => (value > latest ? value : latest), 0n);
  if (height === 0n) return { state: 'running' };
  try {
    const { block, sdkBlock } = await tenant.sdk.cosmos.base.tendermint.v1beta1.getBlockByHeight({
      height,
    });
    const time = block?.header?.time ?? sdkBlock?.header?.time;
    if (time) return { state: 'running', leaseStart: time.toISOString() };
  } catch {
    // Historical block data can be pruned even while the lease is active.
  }
  return { state: 'running', detail: `Leases active since block ${height}` };
}

export async function checkProviderLeaseRuntime(
  owner: string,
  provider: string | undefined,
  dseq: string | undefined,
): Promise<LeaseRuntime> {
  if (!dseq)
    return { state: 'unverified', detail: 'Pass --dseq with the tenant’s deployment sequence' };
  if (!owner || !provider)
    return { state: 'unverified', detail: 'Claim is missing an Akash address' };
  let tenant: TenantService | undefined;
  try {
    tenant = new TenantService(await readConfig());
    await tenant.verifyNetwork();
    const { deployment, groups } = await tenant.deployment(owner, dseq);
    if (deployment?.state === 2) return { state: 'stopped', detail: 'Deployment is closed' };
    if (deployment?.state !== 1 || !groups.length)
      return { state: 'waiting', detail: 'No active deployment' };
    const { leases } = await tenant.leases(owner, dseq, { provider });
    const active = [];
    for (const group of groups) {
      const lease = leases.find(({ lease }) => {
        const id = lease?.id;
        return (
          id &&
          id.owner === owner &&
          id.provider === provider &&
          id.dseq.toString() === dseq &&
          id.gseq === group.id?.gseq
        );
      })?.lease;
      if (!lease?.id)
        return {
          state: 'waiting',
          detail: 'Waiting for an active lease from the claim provider for every group',
        };
      active.push({ id: lease.id, createdAt: lease.createdAt });
    }
    for (const lease of active) {
      if (!(await providerWorkloadReady(lease.id))) {
        return { state: 'waiting', detail: `Workload for group ${lease.id.gseq} is not ready` };
      }
    }
    return await runningLease(
      tenant,
      active.map((lease) => lease.createdAt),
    );
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 5) {
      return { state: 'waiting', detail: 'Deployment was not found' };
    }
    return { state: 'unverified', detail: error instanceof Error ? error.message : String(error) };
  } finally {
    await tenant?.dispose();
  }
}
