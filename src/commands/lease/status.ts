import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { toHex } from 'viem';
import { readClaimRegistration } from '../../services/claim-registration.js';
import { json } from '../../services/config-service.js';
import { readBindingManifest, readDeploymentBinding } from '../../services/deployment-binding.js';
import type { LeaseStep } from '../../services/lease-checklist.js';
import { checkProviderLeaseRuntime, type LeaseRuntime } from '../../services/lease-runtime.js';
import { checkProviderSetup } from '../../services/provider-lease-checks.js';
import { checkTenantSetup } from '../../services/tenant-lease-checks.js';
import {
  deployTenantLease,
  readLeaseDeployment,
  selectLeaseDeployment,
} from '../../services/tenant-lease-deployment.js';
import { sequence } from '../../services/tenant-service.js';

const docsBase = 'https://tomash60.github.io/leasefi/';
const claimDocs =
  'https://github.com/TomasH60/akashx/blob/0b1f54d5de623faa80def24c963b74ff36749b5d/docs/TENANT_CLI.md#list-compute-option-claims-from-anvil';

export default class LeaseStatus extends Command {
  static override description = 'Show the saved claim and fulfillment checklist for a local lease';
  static override aliases = ['order:status'];
  static override args = {
    leaseId: Args.string({
      required: true,
      description: 'Local lease ID returned by claim register',
    }),
  };

  static override flags = {
    sdl: Flags.string({ description: 'Tenant SDL file (defaults to the saved file or ssh.yaml)' }),
    dseq: Flags.string({
      description: 'Akash deployment sequence to check for this lease',
      parse: async (value) => sequence(value).toString(),
    }),
  };

  async confirmDeployment(question: string): Promise<boolean> {
    if (!stdin.isTTY || !stdout.isTTY) return false;
    const prompt = createInterface({ input: stdin, output: stdout });
    const cancel = new AbortController();
    prompt.once('close', () => cancel.abort());
    try {
      const answer = await prompt.question(`${question} [y/N] `, { signal: cancel.signal });
      return /^y(?:es)?$/i.test(answer.trim());
    } catch (error) {
      if (cancel.signal.aborted) return false;
      throw error;
    } finally {
      prompt.close();
    }
  }

  async run() {
    const { args, flags } = await this.parse(LeaseStatus);
    const record = await readClaimRegistration(args.leaseId);
    const { claim, role } = record;
    const fulfilled = record.deliveryConfirmed;
    const akashAddress = role === 'tenant' ? claim.akashTenantAddress : claim.akashProviderAddress;
    const previous = role === 'tenant' ? await readLeaseDeployment(args.leaseId) : undefined;
    const bindingState = await readDeploymentBinding(record);
    const { required, binding } = bindingState;
    if (previous && flags.dseq && flags.dseq !== previous.dseq) {
      this.error(
        `This lease is linked to deployment ${previous.dseq}. Run without --dseq to use it.`,
      );
    }
    const steps: LeaseStep[] = [
      {
        label: 'Exercise recorded',
        state: 'complete',
        detail: record.exerciseTxHash,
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
    const checkTenant = (sdl: string, dseq: string | undefined, network?: string) =>
      checkTenantSetup(claim.akashTenantAddress, claim.akashProviderAddress, {
        sdl,
        dseq,
        ...(network ? { network } : {}),
      });
    const bindingPending = required && !binding;
    const dseq = bindingPending ? undefined : (flags.dseq ?? previous?.dseq ?? binding?.dseq);
    if (binding && dseq !== binding.dseq)
      this.error(`The claim is bound to deployment ${binding.dseq}.`);
    const sdlPath = flags.sdl ?? previous?.file ?? 'ssh.yaml';
    if (bindingState.required && binding && role === 'tenant' && !fulfilled) {
      const hash = await readBindingManifest(sdlPath, bindingState.optionGpu);
      if (binding.gseq !== 1 || hash !== binding.manifestHash)
        this.error('The SDL does not match the deployment bound to this claim.');
    }
    const tenant =
      role === 'tenant' && (!fulfilled || dseq)
        ? await checkTenant(sdlPath, dseq, binding?.network ?? previous?.network)
        : undefined;
    if (tenant && !fulfilled) {
      steps.push(
        ...tenant.steps.map((step, index) =>
          bindingPending && index === 4 && tenant.steps[3]?.state === 'complete'
            ? { ...step, detail: 'Bind the deployment to the claim before continuing.' }
            : step,
        ),
      );
    }
    if (!fulfilled && role === 'provider')
      steps.push(...(await checkProviderSetup(claim.akashProviderAddress)));
    steps.push({
      label: 'Delivery confirmed',
      state: fulfilled ? 'complete' : 'pending',
      docs: claimDocs,
    });

    this.log(`Lease ${record.id} · ${role}`);
    this.log(`Claim #${record.claimId} · ${record.market}`);
    if (binding)
      this.log(`Bound deployment ${binding.network} / ${binding.dseq} / group ${binding.gseq}`);
    if (bindingPending)
      this.log(
        `Bind the claim in the frontend using the output of leasefi lease prepare ${record.id} --sdl <file>.`,
      );
    const window = { start: Number(record.slotStart) * 1000, end: Number(record.slotEnd) * 1000 };
    const start = new Date(window.start).toISOString();
    const end = new Date(window.end).toISOString();
    this.log(`Delivery window ${start} → ${end}`);
    if (record.akashRateUactPerBlock !== undefined)
      this.log(`Akash rate ${record.akashRateUactPerBlock} uact/block`);
    const printRuntime = (runtime: LeaseRuntime, sequence?: string) => {
      const state = {
        running: chalk.green('Running'),
        stopped: 'Stopped',
        waiting: 'Waiting',
        unverified: 'Unverified',
      }[runtime.state];
      const parts = [`Runtime ${state}`];
      if (sequence) parts.push(`Deployment ${sequence}`);
      if (runtime.leaseStart) parts.push(`Lease active since ${runtime.leaseStart}`);
      if (runtime.state === 'running') parts.push(`Scheduled end ${end}`);
      if (runtime.detail) parts.push(runtime.detail);
      this.log(parts.join(' · '));
    };
    const runtime =
      role === 'provider'
        ? await checkProviderLeaseRuntime(
            claim.akashTenantAddress,
            claim.akashProviderAddress,
            dseq,
          )
        : (tenant?.runtime ?? {
            state: 'unverified',
            detail: 'Pass --dseq to check the deployment',
          });
    printRuntime(runtime, dseq);
    this.log(json(claim));
    const markers = {
      complete: chalk.green('[✓]'),
      failed: chalk.red('[✗]'),
      pending: chalk.gray('[ ]'),
    };
    const printStep = ({ label, state, detail, docs, substeps }: LeaseStep, indent = '') => {
      this.log(`${indent}${markers[state]} ${label}${detail ? ` · ${detail}` : ''}`);
      if (state === 'failed') this.log(`${indent}  Docs · ${new URL(docs, docsBase).href}`);
      for (const substep of substeps ?? []) printStep(substep, `${indent}  `);
    };
    steps.forEach((step) => printStep(step));

    if (fulfilled || bindingPending || !tenant?.action) return;
    if (binding && Date.now() >= window.end) {
      this.log('The delivery window has ended.');
      return;
    }
    const { action } = tenant;
    if (binding && toHex(action.hash) !== binding.manifestHash)
      this.error('The SDL changed after checking the deployment binding.');
    const deployment = selectLeaseDeployment(action);
    const question = action.resume
      ? `Resume deployment ${deployment.dseq} on ${deployment.network}, accept any needed bids from ${action.provider}, and send the manifest from ${deployment.file} (transaction fees may apply)?`
      : `Create deployment ${deployment.dseq} on ${deployment.network} from ${deployment.file} with a ${action.deposit} deposit, accept bids from ${action.provider}, and send the manifest (plus transaction fees)?`;
    const scheduled = binding && Date.now() < window.start;
    const prompt = scheduled
      ? `The delivery window opens at ${start}. ${question.slice(0, -1)} when it opens?`
      : question;
    if (!(await this.confirmDeployment(prompt))) return;

    this.log(`Deployment sequence: ${deployment.dseq}`);
    const deploymentStep = tenant.steps[4];
    const manifestStep = tenant.steps[5];
    let activeStep = deploymentStep;
    try {
      await deployTenantLease(
        args.leaseId,
        action,
        deployment,
        previous,
        (line) => this.log(line),
        () => {
          activeStep = manifestStep;
        },
        binding ? window : undefined,
      );
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (activeStep) printStep({ ...activeStep, state: 'failed', detail: error.message });
      this.error(`${error.message}\nRerun lease status to inspect or resume the same deployment.`);
    }
    const updated = await checkTenant(deployment.file, deployment.dseq, deployment.network);
    printRuntime(updated.runtime, deployment.dseq);
    updated.steps.forEach((step, index) => {
      if (index >= 4 || step.state === 'failed') printStep(step);
    });
  }
}
