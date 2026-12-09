import { Args, Command } from '@oclif/core';
import chalk from 'chalk';
import { getConfiguredWalletPath, getWalletPassword } from '../../lib/wallet-flags.js';
import { AkashService } from '../../services/akash-service.js';
import { readClaimRegistration, savedClaimFields } from '../../services/claim-registration.js';
import { json, readConfig } from '../../services/config-service.js';
import { TenantService } from '../../services/tenant-service.js';
import { WalletService } from '../../services/wallet-service.js';

interface OrderStep {
  label: string;
  state: 'complete' | 'failed' | 'pending';
  detail?: string;
}

async function checkTenantWallet(expectedAddress: string): Promise<OrderStep> {
  const label = 'Tenant wallet ready';
  if (!expectedAddress) {
    return { label, state: 'failed', detail: 'Claim is missing the Akash tenant address.' };
  }
  try {
    const password = getWalletPassword();
    const path = await getConfiguredWalletPath();
    const { address } = await new WalletService().load(path, password);
    if (address !== expectedAddress) {
      return {
        label,
        state: 'failed',
        detail: `Configured wallet ${address} differs from ${expectedAddress}.`,
      };
    }
    return { label, state: 'complete', detail: address };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { label, state: 'failed', detail: error.message };
  }
}

async function checkAkashReachability(provider: string | undefined): Promise<OrderStep> {
  const label = 'Akash network and provider reachable';
  if (!provider) {
    return { label, state: 'failed', detail: 'Claim is missing the Akash provider address.' };
  }
  try {
    const config = await readConfig();
    const tenant = new TenantService(config);
    try {
      await tenant.verifyNetwork();
    } finally {
      await tenant.dispose();
    }
    const status = await new AkashService(undefined, {
      name: config.network,
      grpcEndpoint: config.grpc,
    }).getProviderStatus(provider);
    return { label, state: 'complete', detail: `${status.network} · ${status.provider}` };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { label, state: 'failed', detail: error.message };
  }
}

export default class OrderStatus extends Command {
  static override description = 'Show the saved claim and fulfillment checklist for a local order';
  static override args = {
    orderId: Args.string({
      required: true,
      description: 'Local order ID returned by claim register',
    }),
  };

  async run() {
    const { args } = await this.parse(OrderStatus);
    const record = await readClaimRegistration(args.orderId);
    const { claim } = record;
    const fulfilled = claim.deliveryConfirmed;
    const steps: OrderStep[] = [
      { label: 'Exercise recorded', state: 'complete', detail: claim.exerciseTxHash },
      { label: 'Claim registered locally', state: 'complete' },
      {
        label: 'Akash tenant address recorded',
        state: claim.akashTenantAddress ? 'complete' : 'failed',
        detail: claim.akashTenantAddress,
      },
    ];
    // The local snapshot proves confirmation only if the claim was already confirmed at registration.
    if (!fulfilled) {
      steps.push(
        await checkTenantWallet(claim.akashTenantAddress),
        await checkAkashReachability(claim.akashProviderAddress),
        {
          label: 'AKT fees and ACT deposit funded',
          state: 'pending',
          detail: 'leasefi wallet balance',
        },
        {
          label: 'Tenant client certificate published',
          state: 'pending',
          detail: 'leasefi cert status',
        },
        {
          label: 'Deployment YAML prepared and validated',
          state: 'pending',
          detail: 'leasefi deployment validate <file>',
        },
        { label: 'Provider setup ready', state: 'pending' },
        { label: 'Lease started', state: 'pending' },
      );
    }
    steps.push({ label: 'Delivery confirmed', state: fulfilled ? 'complete' : 'pending' });

    this.log(`Order ${record.id}`);
    this.log(`Claim #${claim.claimId} · ${claim.market}`);
    const start = new Date(Number(claim.slotStart) * 1000).toISOString();
    const end = new Date(Number(claim.slotEnd) * 1000).toISOString();
    this.log(`Delivery window ${start} → ${end}`);
    this.log(json(savedClaimFields(claim)));
    const markers = {
      complete: chalk.green('[✓]'),
      failed: chalk.red('[✗]'),
      pending: chalk.gray('[ ]'),
    };
    for (const { label, state, detail } of steps) {
      this.log(`${markers[state]} ${label}${detail ? ` · ${detail}` : ''}`);
    }
  }
}
