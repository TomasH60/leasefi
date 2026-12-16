import { Args, Command, Flags } from '@oclif/core';
import { json } from '../../services/config-service.js';
import { deploymentBindingPlan } from '../../services/deployment-binding.js';

export default class LeasePrepare extends Command {
  static override description = 'Prepare the deployment binding JSON to sign in the frontend';
  static override args = {
    leaseId: Args.string({ required: true, description: 'Tenant lease ID' }),
  };
  static override flags = {
    sdl: Flags.string({ default: 'ssh.yaml', description: 'Deployment SDL file' }),
    dseq: Flags.string({ description: 'Use a specific Akash deployment sequence' }),
  };

  async run() {
    const { args, flags } = await this.parse(LeasePrepare);
    this.log(json(await deploymentBindingPlan(args.leaseId, flags.sdl, flags.dseq)));
  }
}
