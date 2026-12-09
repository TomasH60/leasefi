import { Command } from '@oclif/core';
import { listClaimRegistrations } from '../../services/claim-registration.js';
import { json } from '../../services/config-service.js';

export default class OrderList extends Command {
  static override description = 'List local orders created by claim register';

  async run() {
    await this.parse(OrderList);
    this.log(json({ orders: await listClaimRegistrations() }));
  }
}
