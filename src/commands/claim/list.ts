import { Args, Command } from '@oclif/core';
import { getAddress, isAddress } from 'viem';
import { json } from '../../services/config-service.js';
import { claimsFlags, readClaimsConnection } from '../../lib/claims-flags.js';
import { listOptionClaims } from '../../services/options-claims-service.js';

export default class ClaimList extends Command {
  static override description = 'List option claims for a public EVM wallet address';
  static override args = {
    wallet: Args.string({ required: true, description: 'Public EVM wallet address' }),
  };
  static override flags = claimsFlags;

  async run() {
    const { args, flags } = await this.parse(ClaimList);
    if (!isAddress(args.wallet)) this.error('Enter a valid EVM wallet address.');
    const { rpc, registry } = await readClaimsConnection(flags);
    const { claims } = await listOptionClaims(rpc, registry, getAddress(args.wallet));
    const claimsById = Object.fromEntries(
      claims.map(({ claimId, claim }) => [claimId.toString(), claim]),
    );
    if (Object.keys(claimsById).length !== claims.length) {
      this.error('The configured registry has duplicate claim IDs across markets.');
    }
    this.log(json(claimsById));
  }
}
