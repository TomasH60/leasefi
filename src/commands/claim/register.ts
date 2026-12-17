import { Args, Command, Flags } from '@oclif/core';
import { claimsFlags, parseClaimReference, readClaimsConnection } from '../../lib/claims-flags.js';
import { leaseRoles, registerClaim } from '../../services/claim-registration.js';
import { json } from '../../services/config-service.js';
import { listOptionClaims } from '../../services/options-claims-service.js';

export default class ClaimRegister extends Command {
  static override description =
    'Register an exercised option claim as a lease in the local COP profile';
  static override args = {
    wallet: Args.string({
      required: true,
      description: 'Public EVM address of the tenant or provider',
    }),
    claimId: Args.string({ required: true, description: 'On-chain claim ID' }),
  };
  static override flags = {
    ...claimsFlags,
    role: Flags.option({
      description: 'Role to register when the wallet is both tenant and provider',
      options: leaseRoles,
    })(),
  };

  async run() {
    const { args, flags } = await this.parse(ClaimRegister);
    const { wallet, claimId } = parseClaimReference(args.wallet, args.claimId);
    const { rpc, registry } = await readClaimsConnection(flags);
    const result = await listOptionClaims(rpc, registry, wallet);
    this.log(json(await registerClaim(rpc, result, claimId, flags.role)));
  }
}
