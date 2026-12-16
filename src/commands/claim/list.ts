import { Args, Command } from '@oclif/core';
import { formatUnits, getAddress, isAddress } from 'viem';
import { json } from '../../services/config-service.js';
import { claimsFlags, readClaimsConnection } from '../../lib/claims-flags.js';
import { listOptionClaims, readClaimDelivery } from '../../services/options-claims-service.js';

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
    const { blockNumber, claims } = await listOptionClaims(rpc, registry, getAddress(args.wallet));
    const claimsById = new Map(claims.map((match) => [match.claimId.toString(), match]));
    if (claimsById.size !== claims.length) {
      this.error('The configured registry has duplicate claim IDs across markets.');
    }

    const rows = [];
    for (const [claimId, match] of claimsById) {
      const delivery = await readClaimDelivery(rpc, blockNumber, match);
      rows.push([
        claimId,
        {
          market: match.market,
          ...match.claim,
          ...delivery,
          akashRateUactPerBlock:
            match.claim.akashRateScaled === undefined
              ? null
              : formatUnits(match.claim.akashRateScaled, 6),
        },
      ] as const);
    }
    this.log(json(Object.fromEntries(rows)));
  }
}
