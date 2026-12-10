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
  docs: string;
  detail?: string;
  substeps?: OrderStep[];
}

const docsBase = 'https://tomash60.github.io/leasefi/';
const claimDocs =
  'https://github.com/TomasH60/akashx/blob/0b1f54d5de623faa80def24c963b74ff36749b5d/docs/TENANT_CLI.md#list-compute-option-claims-from-anvil';
const walletDocs = 'use-leasefi/#import-the-prepared-wallet';
const providerInstallDocs = 'guides/provider-service/#step-6-install-and-verify-the-provider';
const providerWalletDocs =
  'guides/provider-service/#step-4-create-and-fund-the-provider-wallet-optional';

async function checkTenantWallet(expectedAddress: string): Promise<OrderStep> {
  const step = { label: 'Tenant wallet ready', docs: walletDocs };
  if (!expectedAddress) {
    return { ...step, state: 'failed', detail: 'Claim is missing the Akash tenant address.' };
  }
  try {
    const password = getWalletPassword();
    const path = await getConfiguredWalletPath();
    const { address } = await new WalletService().load(path, password);
    if (address !== expectedAddress) {
      return {
        ...step,
        state: 'failed',
        detail: `Configured wallet ${address} differs from ${expectedAddress}.`,
      };
    }
    return { ...step, state: 'complete', detail: address };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { ...step, state: 'failed', detail: error.message };
  }
}

async function checkAkashReachability(
  provider: string | undefined,
  role: 'tenant' | 'provider',
): Promise<OrderStep> {
  const network: OrderStep = {
    label: 'Akash RPC and gRPC network',
    state: 'pending',
    docs: 'use-leasefi/#select-the-same-network-and-provider',
  };
  const registration: OrderStep = {
    label: 'Provider registered on Akash',
    state: 'pending',
    docs: providerInstallDocs,
    detail: 'Waiting for Akash network verification',
  };
  const gateway: OrderStep = {
    label: 'Provider gateway reachable',
    state: 'pending',
    docs: 'guides/tenant-setup/#test-from-the-tenant',
    detail: 'Waiting for on-chain provider registration',
  };
  const step = {
    label: 'Akash network and provider reachable',
    docs: 'guides/tenant-cli/#configuration-and-diagnostics',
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
  const step = {
    label: 'Provider Helm values configured',
    docs: 'guides/provider-service/#step-5-create-the-provider-configuration',
  };
  const path = join(homedir(), 'akash-lab', 'provider.yaml');
  let source: string;
  try {
    source = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ...step, state: 'pending', detail: `Local file missing: ${path}` };
    }
    return { ...step, state: 'failed', detail: `Could not read ${path}` };
  }
  try {
    const values = yaml.raw<{ from?: string; chainid?: string; node?: string }>(source);
    const config = await readConfig();
    if (values?.from !== provider || !provider) {
      return {
        ...step,
        state: 'failed',
        detail: `Set from in ${path} to the claim’s provider address.`,
      };
    }
    if (values.chainid !== config.network) {
      return { ...step, state: 'failed', detail: `Set chainid in ${path} to ${config.network}.` };
    }
    const node = new URL(values.node ?? '');
    if (!['http:', 'https:'].includes(node.protocol)) throw new Error('Invalid RPC URL');
    return { ...step, state: 'complete', detail: `${values.chainid} · ${node.origin}` };
  } catch {
    return { ...step, state: 'failed', detail: `Check the YAML and node RPC URL in ${path}.` };
  }
}

const runCommand = promisify(execFile);

async function checkLocalKubectl(
  label: string,
  args: string[],
  summarize: (stdout: string) => Pick<OrderStep, 'state' | 'detail'> & { docs?: string },
): Promise<OrderStep> {
  const step = { label, docs: providerInstallDocs };
  const command = `kubectl -n akash-services ${args.join(' ')}`;
  try {
    const { stdout } = await runCommand('kubectl', ['-n', 'akash-services', ...args], {
      timeout: 8_000,
    });
    return { ...step, ...summarize(stdout) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ...step, state: 'pending', detail: 'kubectl unavailable on this machine' };
    }
    return { ...step, state: 'failed', detail: `Could not complete: ${command}` };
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
          return {
            state: 'failed',
            detail: 'Init reported insufficient funds or fees',
            docs: providerWalletDocs,
          };
        }
        if (/failed to decrypt private key|PROVIDER_ADDRESS variable is empty/i.test(stdout)) {
          return {
            state: 'failed',
            detail: 'Init could not load the provider key',
            docs: providerWalletDocs,
          };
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
  {
    label: 'AKT fees and ACT deposit funded',
    state: 'pending',
    detail: 'leasefi wallet balance',
    docs: 'deploy-with-leasefi/#verify-the-workload-and-funds',
  },
  {
    label: 'Tenant client certificate published',
    state: 'pending',
    detail: 'leasefi cert status',
    docs: 'use-leasefi/#prepare-leasefis-client-certificate',
  },
  {
    label: 'Deployment YAML prepared and validated',
    state: 'pending',
    detail: 'leasefi deployment validate <file>',
    docs: 'deploy-with-leasefi/#verify-the-workload-and-funds',
  },
];

const providerPreparation: OrderStep[] = [
  {
    label: 'Kubernetes cluster ready',
    state: 'pending',
    detail: 'kubectl get nodes',
    docs: 'guides/provider-cluster/#step-1-configure-the-kubernetes-cluster-on-the-provider-pc',
  },
  {
    label: 'Akash operators ready',
    state: 'pending',
    detail: 'kubectl -n akash-services get deployments',
    docs: 'guides/provider-cluster/#step-2-prepare-kubernetes-and-install-the-akash-operators',
  },
  {
    label: 'Provider wallet imported',
    state: 'pending',
    detail: 'provider-services keys show <key-name> -a',
    docs: providerWalletDocs,
  },
  {
    label: 'Provider AKT funded for fees and bids',
    state: 'pending',
    detail: 'provider-services query bank balances <address>',
    docs: providerWalletDocs,
  },
  {
    label: 'Provider API reachable from tenant',
    state: 'pending',
    detail: 'verify TCP ports 8443 and 8444 from the tenant machine',
    docs: 'guides/provider-network/#step-7-expose-provider-api',
  },
  {
    label: 'Bid submitted for the tenant deployment',
    state: 'pending',
    docs: 'provider-test/#inspect-the-provider-when-a-milestone-fails',
  },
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
      {
        label: 'Exercise recorded',
        state: 'complete',
        detail: claim.exerciseTxHash,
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
    if (!fulfilled) {
      if (role === 'tenant') steps.push(await checkTenantWallet(claim.akashTenantAddress));
      steps.push(
        await checkAkashReachability(claim.akashProviderAddress, role),
        ...(role === 'tenant' ? tenantPreparation : providerPreparation),
        {
          label: 'Lease started',
          state: 'pending',
          docs: 'deploy-with-leasefi/#create-the-deployment-and-select-a-bid',
        },
      );
    }
    steps.push({
      label: 'Delivery confirmed',
      state: fulfilled ? 'complete' : 'pending',
      docs: claimDocs,
    });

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
    const printStep = ({ label, state, detail, docs, substeps }: OrderStep, indent = '') => {
      this.log(`${indent}${markers[state]} ${label}${detail ? ` · ${detail}` : ''}`);
      if (state === 'failed') this.log(`${indent}  Docs · ${new URL(docs, docsBase).href}`);
      for (const substep of substeps ?? []) printStep(substep, `${indent}  `);
    };
    steps.forEach((step) => printStep(step));
  }
}
