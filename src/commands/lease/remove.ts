import { Args, Command } from '@oclif/core';
import { removeClaimRegistration } from '../../services/claim-registration.js';
import { json } from '../../services/config-service.js';

export default class LeaseRemove extends Command {
  static override description = 'Remove a local lease from the current LeaseFi profile';
  static override aliases = ['order:remove'];
  static override args = {
    leaseId: Args.string({ required: true, description: 'Local lease ID from lease list' }),
  };

  async run() {
    const { args } = await this.parse(LeaseRemove);
    await removeClaimRegistration(args.leaseId);
    this.log(json({ leaseId: args.leaseId, removed: true }));
  }
}
