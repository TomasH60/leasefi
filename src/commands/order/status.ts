import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { readClaimRegistration, savedClaimFields } from '../../services/claim-registration.js';
import { json } from '../../services/config-service.js';
import type { OrderStep } from '../../services/order-checklist.js';
import { checkProviderSetup } from '../../services/provider-order-checks.js';
import { checkTenantSetup } from '../../services/tenant-order-checks.js';
import { sequence } from '../../services/tenant-service.js';

const docsBase = 'https://tomash60.github.io/leasefi/';
const claimDocs =
  'https://github.com/TomasH60/akashx/blob/0b1f54d5de623faa80def24c963b74ff36749b5d/docs/TENANT_CLI.md#list-compute-option-claims-from-anvil';

export default class OrderStatus extends Command {
  static override description = 'Show the saved claim and fulfillment checklist for a local order';
  static override args = {
    orderId: Args.string({
      required: true,
      description: 'Local order ID returned by claim register',
    }),
  };

  static override flags = {
    sdl: Flags.string({ default: 'ssh.yaml', description: 'Tenant SDL file' }),
    dseq: Flags.string({
      description: 'Akash deployment sequence to check for this tenant order',
      parse: async (value) => sequence(value).toString(),
    }),
  };

  async run() {
    const { args, flags } = await this.parse(OrderStatus);
    const record = await readClaimRegistration(args.orderId);
    const { claim, role } = record;
    const fulfilled = claim.deliveryConfirmed;
    const akashAddress = role === 'tenant' ? claim.akashTenantAddress : claim.akashProviderAddress;
    const steps: OrderStep[] = [
      {
        label: 'Exercise recorded',
        state: 'complete',
        detail: claim.exerciseTxHash,
        docs: claimDocs,
      },
      { label: 'Claim registered locally', state: 'complete', docs: claimDocs },
      {
        label: `Akash ${role} address recorded`,
        state: akashAddress ? 'complete' : 'failed',
        docs: claimDocs,
        ...(akashAddress ? { detail: akashAddress } : {}),
      },
    ];
    // The local snapshot proves confirmation only if the claim was already confirmed at registration.
    if (!fulfilled) {
      const setup =
        role === 'provider'
          ? await checkProviderSetup(claim.akashProviderAddress)
          : await checkTenantSetup(claim.akashTenantAddress, claim.akashProviderAddress, {
              sdl: flags.sdl,
              dseq: flags.dseq,
            });
      steps.push(...setup);
    }
    steps.push({
      label: 'Delivery confirmed',
      state: fulfilled ? 'complete' : 'pending',
      docs: claimDocs,
    });

    this.log(`Order ${record.id} · ${role}`);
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
    const printStep = ({ label, state, detail, docs, substeps }: OrderStep, indent = '') => {
      this.log(`${indent}${markers[state]} ${label}${detail ? ` · ${detail}` : ''}`);
      if (state === 'failed') this.log(`${indent}  Docs · ${new URL(docs, docsBase).href}`);
      for (const substep of substeps ?? []) printStep(substep, `${indent}  `);
    };
    steps.forEach((step) => printStep(step));
  }
}
