import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { yaml } from '@akashnetwork/chain-sdk';
import { Args, Command } from '@oclif/core';
import chalk from 'chalk';
import { getConfiguredWalletPath, getWalletPassword } from '../../lib/wallet-flags.js';
import { AkashService } from '../../services/akash-service.js';
import { readClaimRegistration, savedClaimFields } from '../../services/claim-registration.js';
import { json, readConfig } from '../../services/config-service.js';
import { TenantService } from '../../services/tenant-service.js';
import { WalletService } from '../../services/wallet-service.js';

interface OrderStep {
  label: string;
  state: 'complete' | 'failed' | 'pending';
  detail?: string;
  substeps?: OrderStep[];
}

async function checkTenantWallet(expectedAddress: string): Promise<OrderStep> {
  const label = 'Tenant wallet ready';
  if (!expectedAddress) {
    return { label, state: 'failed', detail: 'Claim is missing the Akash tenant address.' };
  }
  try {
    const password = getWalletPassword();
    const path = await getConfiguredWalletPath();
    const { address } = await new WalletService().load(path, password);
    if (address !== expectedAddress) {
      return {
        label,
        state: 'failed',
        detail: `Configured wallet ${address} differs from ${expectedAddress}.`,
      };
    }
    return { label, state: 'complete', detail: address };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { label, state: 'failed', detail: error.message };
  }
}

async function checkAkashReachability(
  provider: string | undefined,
  role: 'tenant' | 'provider',
): Promise<OrderStep> {
  const network: OrderStep = { label: 'Akash RPC and gRPC network', state: 'pending' };
  const registration: OrderStep = {
    label: 'Provider registered on Akash',
    state: 'pending',
    detail: 'Waiting for Akash network verification',
  };
  const gateway: OrderStep = {
    label: 'Provider gateway reachable',
    state: 'pending',
    detail: 'Waiting for on-chain provider registration',
  };
  const step = {
    label: 'Akash network and provider reachable',
    substeps: [network, registration, gateway],
  };
  if (role === 'provider') {
    step.substeps.unshift(...(await checkLocalProviderSetup(provider)));
  }
  let current = network;
  try {
    const config = await readConfig();
    const tenant = new TenantService(config);
    try {
      await tenant.verifyNetwork();
    } finally {
      await tenant.dispose();
    }
    Object.assign(network, { state: 'complete', detail: config.network });
    current = registration;
    if (!provider) throw new Error('Claim is missing the Akash provider address.');
    const akash = new AkashService(undefined, {
      name: config.network,
      grpcEndpoint: config.grpc,
    });
    const record = await akash.getProviderRegistration(provider);
    Object.assign(registration, { state: 'complete', detail: provider });
    current = gateway;
    await akash.checkProviderGateway(record);
    Object.assign(gateway, { state: 'complete', detail: 'gRPC port 8444' });
    return { ...step, state: 'complete', detail: `${config.network} · ${provider}` };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    Object.assign(current, { state: 'failed', detail: error.message });
    return { ...step, state: 'failed', detail: error.message };
  }
}

async function checkProviderHelmValues(provider: string | undefined): Promise<OrderStep> {
  const label = 'Provider Helm values configured';
  const path = join(homedir(), 'akash-lab', 'provider.yaml');
  let source: string;
  try {
    source = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { label, state: 'pending', detail: `Local file missing: ${path}` };
    }
    return { label, state: 'failed', detail: `Could not read ${path}` };
  }
  try {
    const values = yaml.raw<{ from?: string; chainid?: string; node?: string }>(source);
    const config = await readConfig();
    if (values?.from !== provider || !provider) {
      return {
        label,
        state: 'failed',
        detail: `Set from in ${path} to the claim’s provider address.`,
      };
    }
    if (values.chainid !== config.network) {
      return { label, state: 'failed', detail: `Set chainid in ${path} to ${config.network}.` };
    }
    const node = new URL(values.node ?? '');
    if (!['http:', 'https:'].includes(node.protocol)) throw new Error('Invalid RPC URL');
    return { label, state: 'complete', detail: `${values.chainid} · ${node.origin}` };
  } catch {
    return { label, state: 'failed', detail: `Check the YAML and node RPC URL in ${path}.` };
  }
}

const runCommand = promisify(execFile);

async function checkLocalKubectl(
  label: string,
  args: string[],
  summarize: (stdout: string) => Pick<OrderStep, 'state' | 'detail'>,
): Promise<OrderStep> {
  const command = `kubectl -n akash-services ${args.join(' ')}`;
  try {
    const { stdout } = await runCommand('kubectl', ['-n', 'akash-services', ...args], {
      timeout: 8_000,
    });
    return { label, ...summarize(stdout) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { label, state: 'pending', detail: 'kubectl unavailable on this machine' };
    }
    return { label, state: 'failed', detail: `Could not complete: ${command}` };
  }
}

function checkLocalProviderSetup(provider: string | undefined) {
  return Promise.all([
    checkProviderHelmValues(provider),
    checkLocalKubectl(
      'Provider service running',
      ['rollout', 'status', 'statefulset/akash-provider', '--timeout=5s'],
      () => ({ state: 'complete' }),
    ),
    checkLocalKubectl(
      'Provider init logs',
      ['logs', 'akash-provider-0', '-c', 'init', '--tail=100'],
      (stdout) => {
        // The init script traces shell commands. Report known errors without echoing its output.
        if (/insufficient funds|insufficient fee|not enough funds/i.test(stdout)) {
          return { state: 'failed', detail: 'Init reported insufficient funds or fees' };
        }
        if (/failed to decrypt private key|PROVIDER_ADDRESS variable is empty/i.test(stdout)) {
          return { state: 'failed', detail: 'Init could not load the provider key' };
        }
        return {
          state: 'complete',
          detail: 'Logs retrieved. See the on-chain registration check below.',
        };
      },
    ),
  ]);
}

const tenantPreparation: OrderStep[] = [
  { label: 'AKT fees and ACT deposit funded', state: 'pending', detail: 'leasefi wallet balance' },
  { label: 'Tenant client certificate published', state: 'pending', detail: 'leasefi cert status' },
  {
    label: 'Deployment YAML prepared and validated',
    state: 'pending',
    detail: 'leasefi deployment validate <file>',
  },
];

const providerPreparation: OrderStep[] = [
  { label: 'Kubernetes cluster ready', state: 'pending', detail: 'kubectl get nodes' },
  {
    label: 'Akash operators ready',
    state: 'pending',
    detail: 'kubectl -n akash-services get deployments',
  },
  {
    label: 'Provider wallet imported',
    state: 'pending',
    detail: 'provider-services keys show <key-name> -a',
  },
  {
    label: 'Provider AKT funded for fees and bids',
    state: 'pending',
    detail: 'provider-services query bank balances <address>',
  },
  {
    label: 'Provider API reachable from tenant',
    state: 'pending',
    detail: 'verify TCP ports 8443 and 8444 from the tenant machine',
  },
  { label: 'Bid submitted for the tenant deployment', state: 'pending' },
];

export default class OrderStatus extends Command {
  static override description = 'Show the saved claim and fulfillment checklist for a local order';
  static override args = {
    orderId: Args.string({
      required: true,
      description: 'Local order ID returned by claim register',
    }),
  };

  async run() {
    const { args } = await this.parse(OrderStatus);
    const record = await readClaimRegistration(args.orderId);
    const { claim, role } = record;
    const fulfilled = claim.deliveryConfirmed;
    const akashAddress = role === 'tenant' ? claim.akashTenantAddress : claim.akashProviderAddress;
    const steps: OrderStep[] = [
      { label: 'Exercise recorded', state: 'complete', detail: claim.exerciseTxHash },
      { label: 'Claim registered locally', state: 'complete' },
      {
        label: `Akash ${role} address recorded`,
        state: akashAddress ? 'complete' : 'failed',
        ...(akashAddress ? { detail: akashAddress } : {}),
      },
    ];
    // The local snapshot proves confirmation only if the claim was already confirmed at registration.
    if (!fulfilled) {
      if (role === 'tenant') steps.push(await checkTenantWallet(claim.akashTenantAddress));
      steps.push(
        await checkAkashReachability(claim.akashProviderAddress, role),
        ...(role === 'tenant' ? tenantPreparation : providerPreparation),
        { label: 'Lease started', state: 'pending' },
      );
    }
    steps.push({ label: 'Delivery confirmed', state: fulfilled ? 'complete' : 'pending' });

    this.log(`Order ${record.id} · ${role}`);
    this.log(`Claim #${claim.claimId} · ${claim.market}`);
    const start = new Date(Number(claim.slotStart) * 1000).toISOString();
    const end = new Date(Number(claim.slotEnd) * 1000).toISOString();
    this.log(`Delivery window ${start} → ${end}`);
    this.log(json(savedClaimFields(claim)));
    const markers = {
      complete: chalk.green('[✓]'),
      failed: chalk.red('[✗]'),
      pending: chalk.gray('[ ]'),
    };
    for (const { label, state, detail, substeps } of steps) {
      this.log(`${markers[state]} ${label}${detail ? ` · ${detail}` : ''}`);
      for (const substep of substeps ?? []) {
        const { label, state, detail } = substep;
        this.log(`  ${markers[state]} ${label}${detail ? ` · ${detail}` : ''}`);
      }
    }
  }
}
