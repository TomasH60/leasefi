import { getConfiguredWalletPath, getWalletPassword } from '../lib/wallet-flags.js';
import { AkashService } from './akash-service.js';
import { readConfig } from './config-service.js';
import { isReady } from './deploy-workflow.js';
import { runOrderChecks } from './order-checklist.js';
import { ProviderClient } from './provider-client.js';
import { loadSDL } from './sdl-service.js';
import { TenantService, type LeaseSelection } from './tenant-service.js';
import { WalletService } from './wallet-service.js';

const networkDocs = 'use-leasefi/#select-the-same-network-and-provider';

async function checkNetwork(tenant: TenantService, provider: string) {
  const { network, grpc } = tenant.config;
  const akash = new AkashService(undefined, { name: network, grpcEndpoint: grpc });
  let registration: Awaited<ReturnType<AkashService['getProviderRegistration']>> | undefined;
  const substeps = await runOrderChecks([
    {
      label: 'Akash RPC and gRPC network',
      docs: networkDocs,
      run: async () => (await tenant.verifyNetwork()).network,
    },
    {
      label: 'Provider registered on Akash',
      docs: 'guides/provider-service/#step-6-install-and-verify-the-provider',
      run: async () => {
        if (!provider) throw new Error('Claim is missing the Akash provider address.');
        registration = await akash.getProviderRegistration(provider);
        return registration.owner;
      },
    },
    {
      label: 'Provider gateway reachable',
      docs: 'guides/tenant-setup/#test-from-the-tenant',
      run: async () => {
        if (!registration) throw new Error('Provider registration is missing.');
        await akash.checkProviderGateway(registration);
        return 'gRPC port 8444';
      },
    },
  ]);
  const failure = substeps.find((step) => step.state === 'failed');
  return failure
    ? { state: 'failed' as const, detail: failure.label, substeps }
    : { state: 'complete' as const, detail: `${network} · ${provider}`, substeps };
}

async function checkCertificate(tenant: TenantService, owner: string) {
  const local = await tenant.certificate(owner).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('Tenant client certificate is missing. Run leasefi cert create --yes.', {
        cause: error,
      });
    }
    throw error;
  });
  const { certificates } = await tenant.certificates(owner);
  if (
    !certificates.some(
      (item) =>
        item.certificate?.state === 1 &&
        Buffer.from(item.certificate.cert).equals(Buffer.from(local.cert)),
    )
  ) {
    throw new Error(
      'The local client certificate is not published as valid for this tenant. Run leasefi cert create --yes.',
    );
  }
  return 'Tenant client certificate is valid and published';
}

async function findDeployment(tenant: TenantService, owner: string, dseq: string) {
  try {
    return await tenant.deployment(owner, dseq);
  } catch (error) {
    // The RPC transport uses gRPC status 5 for NOT_FOUND.
    if (error instanceof Error && 'code' in error && error.code === 5) return;
    throw error;
  }
}

async function checkFunds(
  tenant: TenantService,
  owner: string,
  sdl: Awaited<ReturnType<typeof loadSDL>>,
) {
  const denoms = new Set(
    sdl.groupSpecs.flatMap((group) => group.resources.map((item) => item.price?.denom)),
  );
  const [denom] = denoms;
  if (denoms.size !== 1 || (denom !== 'uact' && denom !== 'uakt')) {
    throw new Error('Use one pricing denomination (uact or uakt) throughout the SDL.');
  }
  const { params } = await tenant.sdk.akash.deployment.v1beta4.getParams({});
  const minimum = params?.minDeposits.find((item) => item.denom === denom);
  if (!minimum) throw new Error(`The chain does not report a minimum ${denom} deposit.`);
  const { balances } = await tenant.balances(owner);
  const amount = (name: string) =>
    BigInt(balances.find((balance) => balance.denom === name)?.amount ?? '0');
  if (amount(denom) < BigInt(minimum.amount)) {
    throw new Error(`Tenant needs at least ${minimum.amount}${denom} for the deployment deposit.`);
  }
  if (amount('uakt') <= (denom === 'uakt' ? BigInt(minimum.amount) : 0n)) {
    throw new Error('Tenant needs additional AKT for transaction fees.');
  }
  return `SDL valid · minimum deposit ${minimum.amount}${denom} covered · AKT available for fees`;
}

export async function checkTenantSetup(
  owner: string,
  provider = '',
  { sdl: file, dseq = '' }: { sdl: string; dseq: string | undefined },
) {
  let tenant: TenantService | undefined;
  const service = async () => (tenant ??= new TenantService(await readConfig()));
  let current: Awaited<ReturnType<typeof findDeployment>>;
  const selections: LeaseSelection[] = [];
  try {
    return await runOrderChecks(
      [
        {
          label: 'Step 1. Import the prepared wallet',
          docs: 'use-leasefi/#import-the-prepared-wallet',
          run: async () => {
            const password = getWalletPassword();
            const path = await getConfiguredWalletPath();
            const { address } = await new WalletService().load(path, password);
            if (address !== owner)
              throw new Error(`Configured wallet ${address} differs from ${owner}.`);
            return address;
          },
        },
        {
          label: 'Step 2. Select the same network and provider',
          docs: networkDocs,
          run: async () => checkNetwork(await service(), provider),
        },
        {
          label: 'Step 3. Prepare LeaseFi’s client certificate',
          docs: 'use-leasefi/#prepare-leasefis-client-certificate',
          run: async () => checkCertificate(await service(), owner),
        },
        {
          label: 'Step 4. Verify the workload and funds',
          docs: 'deploy-with-leasefi/#verify-the-workload-and-funds',
          run: async () => {
            const sdl = await loadSDL(file);
            const active = await service();
            if (dseq) current = await findDeployment(active, owner, dseq);
            if (!current?.deployment) return checkFunds(active, owner, sdl);
            if (current.deployment.state !== 1)
              throw new Error(`Deployment ${dseq} is not active.`);
            if (!Buffer.from(current.deployment.hash).equals(Buffer.from(sdl.hash))) {
              throw new Error(
                'SDL manifest hash does not match the selected deployment. Use its original SDL.',
              );
            }
            return `SDL matches active deployment ${dseq} · deposit already escrowed`;
          },
        },
        {
          label: 'Step 5. Create the deployment and select a bid',
          docs: 'deploy-with-leasefi/#create-the-deployment-and-select-a-bid',
          run: async () => {
            if (!dseq)
              return {
                state: 'pending',
                detail: 'Create the deployment, then rerun with --dseq <sequence>.',
              };
            if (!current?.deployment)
              return {
                state: 'pending',
                detail: `Create deployment ${dseq} before checking its lease.`,
              };
            const active = await service();
            const { leases } = await active.leases(owner, dseq, { provider });
            if (!current.groups.length)
              throw new Error(`Deployment ${dseq} has no resource groups.`);
            for (const group of current.groups) {
              if (!group.id) throw new Error('Chain returned a group without an ID.');
              const { gseq } = group.id;
              const lease = leases.find((item) => item.lease?.id?.gseq === gseq)?.lease?.id;
              if (!lease) {
                const { bids } = await active.bids(owner, dseq, { provider, gseq });
                return {
                  state: 'pending',
                  detail: bids.length
                    ? `Accept the provider’s bid for group ${gseq}.`
                    : `Waiting for a bid from ${provider} for group ${gseq}.`,
                };
              }
              selections.push({ provider, gseq, oseq: lease.oseq });
            }
            return `Active lease with ${provider} for every group in deployment ${dseq}`;
          },
        },
        {
          label: 'Step 6. Send the same SDL and check readiness',
          docs: 'deploy-with-leasefi/#send-the-same-sdl-and-check-readiness',
          run: async () => {
            const client = new ProviderClient(await service());
            for (const selection of selections) {
              if (!isReady(await client.status(dseq, selection))) {
                return {
                  state: 'pending',
                  detail: `Send the manifest if needed and wait for group ${selection.gseq} to become ready.`,
                };
              }
            }
            return `Provider reports the workloads for deployment ${dseq} ready`;
          },
        },
      ],
      owner ? undefined : 'the claim’s Akash tenant address',
    );
  } finally {
    await tenant?.dispose();
  }
}
