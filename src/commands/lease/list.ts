import { Args, Command } from '@oclif/core';
import { tenantFlags, leaseFlags, configOverrides } from '../../lib/tenant-flags.js';
import { listClaimRegistrations } from '../../services/claim-registration.js';
import { readConfig, json } from '../../services/config-service.js';
import { TenantService } from '../../services/tenant-service.js';
export default class LeaseList extends Command {
  static override description =
    'List saved leases, or query active Akash leases for a deployment sequence';
  static override aliases = ['order:list'];
  static override args = {
    dseq: Args.string({ description: 'Akash deployment sequence (omit to list saved leases)' }),
  };
  static override flags = { ...tenantFlags, ...leaseFlags };
  async run() {
    const { args, flags } = await this.parse(LeaseList);
    if (args.dseq === undefined) {
      this.log(json({ leases: await listClaimRegistrations() }));
      return;
    }
    const service = new TenantService(await readConfig(configOverrides(flags)), (line) =>
      this.log(line),
    );
    try {
      await service.verifyNetwork();
      this.log(json(await service.leases(await service.owner(), args.dseq, flags)));
    } finally {
      await service.dispose();
    }
  }
}
