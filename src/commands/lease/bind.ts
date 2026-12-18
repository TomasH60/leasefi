import { stdin, stderr } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { Args, Command, Flags } from '@oclif/core';
import { json } from '../../services/config-service.js';
import { bindLease } from '../../services/lease-binding.js';

export default class LeaseBind extends Command {
  static override description = 'Sign and submit the prepared deployment binding on the EVM';
  static override args = {
    leaseId: Args.string({ required: true, description: 'Tenant lease ID' }),
  };
  static override flags = {
    yes: Flags.boolean({
      char: 'y',
      description: 'Submit the immutable binding without prompting',
    }),
  };

  async run() {
    const { args, flags } = await this.parse(LeaseBind);
    const result = await bindLease(args.leaseId, async (plan) => {
      if (flags.yes) return true;
      if (!stdin.isTTY)
        this.error('Review the prepared plan and pass --yes to submit non-interactively.');
      const prompt = createInterface({ input: stdin, output: stderr });
      try {
        const answer = await prompt.question(
          `${json(plan)}\nSign this irreversible EVM binding and pay gas? [y/N] `,
        );
        return /^y(es)?$/i.test(answer.trim());
      } finally {
        prompt.close();
      }
    });
    this.log(json(result));
  }
}
