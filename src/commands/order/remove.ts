import { Args, Command } from '@oclif/core';
import { removeClaimRegistration } from '../../services/claim-registration.js';
import { json } from '../../services/config-service.js';

export default class OrderRemove extends Command {
  static override description = 'Remove a local order from the current LeaseFi profile';
  static override args = {
    orderId: Args.string({ required: true, description: 'Local order ID from order list' }),
  };

  async run() {
    const { args } = await this.parse(OrderRemove);
    await removeClaimRegistration(args.orderId);
    this.log(json({ orderId: args.orderId, removed: true }));
  }
}
