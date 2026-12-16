import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { yaml } from '@akashnetwork/chain-sdk';
import { AkashService } from './akash-service.js';
import { readConfig } from './config-service.js';
import { runLeaseChecks } from './lease-checklist.js';
import { TenantService } from './tenant-service.js';

const runCommand = promisify(execFile);

async function command(program: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await runCommand(program, args, { timeout: 8_000 });
    return stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`${program} is unavailable on this machine.`, { cause: error });
    }
    throw new Error(`Could not complete: ${program} ${args.join(' ')}`, { cause: error });
  }
}

function kubectl(...args: string[]) {
  return command('kubectl', ['-n', 'akash-services', ...args]);
}

export async function providerWorkloadReady(lease: {
  owner: string;
  provider: string;
  dseq: bigint;
  gseq: number;
  oseq: number;
}): Promise<boolean> {
  const selector = Object.entries({
    owner: lease.owner,
    provider: lease.provider,
    dseq: lease.dseq,
    gseq: lease.gseq,
    oseq: lease.oseq,
  })
    .map(([field, value]) => `akash.network/lease.id.${field}=${value}`)
    .join(',');
  const manifests = JSON.parse(
    await command('kubectl', ['-n', 'lease', 'get', 'manifests', '-l', selector, '-o', 'json']),
  ) as {
    items: {
      metadata: { name: string; labels?: Record<string, string> };
      spec?: { group?: { services?: { name: string }[] } };
    }[];
  };
  const manifest = manifests.items[0];
  if (!manifest) return false;
  if (manifests.items.length !== 1)
    throw new Error('Multiple Kubernetes manifests match the lease.');
  const services = manifest.spec?.group?.services;
  if (!services?.length) throw new Error('The lease manifest does not list its workload services.');
  const namespace = manifest.metadata.labels?.['akash.network/namespace'] ?? manifest.metadata.name;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(namespace)) throw new Error('Invalid lease namespace.');
  const workloads = JSON.parse(
    await command('kubectl', [
      '-n',
      namespace,
      'get',
      'deployments,statefulsets',
      '-l',
      'akash.network=true',
      '-o',
      'json',
    ]),
  ) as {
    items: {
      metadata: {
        generation?: number;
        deletionTimestamp?: string;
        labels?: Record<string, string>;
      };
      spec?: { replicas?: number };
      status?: { observedGeneration?: number; availableReplicas?: number; readyReplicas?: number };
    }[];
  };
  return services.every(({ name }) => {
    const workload = workloads.items.find(
      (item) => item.metadata.labels?.['akash.network/manifest-service'] === name,
    );
    if (!workload) return false;
    const { metadata, spec, status } = workload;
    const desired = spec?.replicas ?? 1;
    const ready = status?.availableReplicas ?? status?.readyReplicas ?? 0;
    return (
      !metadata.deletionTimestamp &&
      desired > 0 &&
      ready >= desired &&
      (metadata.generation === undefined ||
        (status?.observedGeneration ?? 0) >= metadata.generation)
    );
  });
}

async function checkCluster() {
  const {
    items,
  }: {
    items: {
      spec?: { unschedulable?: boolean };
      status?: { conditions?: { type: string; status: string }[] };
    }[];
  } = JSON.parse(await command('kubectl', ['get', 'nodes', '-o', 'json']));
  if (
    !items.some(
      (node) =>
        !node.spec?.unschedulable &&
        node.status?.conditions?.some(
          (condition) => condition.type === 'Ready' && condition.status === 'True',
        ),
    )
  ) {
    throw new Error('No schedulable Kubernetes node is Ready.');
  }
  return 'Kubernetes has a schedulable Ready node';
}

async function checkOperators() {
  await kubectl('rollout', 'status', 'deployment/operator-inventory', '--timeout=5s');
  await kubectl('rollout', 'status', 'deployment/operator-hostname', '--timeout=5s');
  return 'Inventory and hostname operator rollouts are ready';
}

async function checkNetwork() {
  const config = await readConfig();
  const tenant = new TenantService(config);
  try {
    const { network } = await tenant.verifyNetwork();
    return network;
  } finally {
    await tenant.dispose();
  }
}

async function requireLabFile(directory: string, name: string) {
  const path = join(directory, name);
  const file = await stat(path).catch(() => undefined);
  if (!file?.isFile() || file.size === 0) throw new Error(`Missing or empty file: ${path}`);
  return path;
}

async function checkWallet(directory: string, provider: string) {
  const addressFile = await requireLabFile(directory, 'provider-address.txt');
  if ((await readFile(addressFile, 'utf8')).trim() !== provider) {
    throw new Error(`Set ${addressFile} to the claim’s provider address ${provider}.`);
  }
  await requireLabFile(directory, 'key.txt');
  await requireLabFile(directory, 'key-pass.txt');
  const tenant = new TenantService(await readConfig());
  try {
    const { balances } = await tenant.balances(provider);
    const amount = balances.find((balance) => balance.denom === 'uakt')?.amount ?? '0';
    if (BigInt(amount) <= 0n) throw new Error(`${provider} has no AKT for provider transactions.`);
    return `${provider} · ${amount} uakt · wallet export files present`;
  } finally {
    await tenant.dispose();
  }
}

async function checkHelmValues(directory: string, provider: string) {
  const path = await requireLabFile(directory, 'provider.yaml');
  const source = await readFile(path, 'utf8');
  const { network } = await readConfig();
  let values;
  let node;
  try {
    values = yaml.raw<{
      from?: string;
      chainid?: string;
      node?: string;
      key?: string;
      keysecret?: string;
    }>(source);
    node = new URL(values?.node ?? '');
  } catch {
    throw new Error(`Check the YAML and node RPC URL in ${path}.`);
  }
  if (!['http:', 'https:'].includes(node.protocol))
    throw new Error(`Use an HTTP(S) node RPC URL in ${path}.`);
  if (values.from !== provider) throw new Error(`Set from in ${path} to ${provider}.`);
  if (values.chainid !== network) throw new Error(`Set chainid in ${path} to ${network}.`);
  const key = await readFile(join(directory, 'key.txt'), 'base64');
  const keysecret = await readFile(join(directory, 'key-pass.txt'), 'base64');
  if (values.key !== key || values.keysecret !== keysecret) {
    throw new Error(
      `Regenerate key and keysecret in ${path} from the current wallet export files.`,
    );
  }
  await requireLabFile(directory, 'price_script.sh');
  return `${network} · ${node.origin}`;
}

async function checkProviderService(provider: string) {
  try {
    await kubectl('rollout', 'status', 'statefulset/akash-provider', '--timeout=5s');
  } catch (error) {
    const args = ['logs', 'akash-provider-0', '-c', 'init', '--tail=100'];
    const logs = await kubectl(...args, '--previous')
      .catch(() => kubectl(...args))
      .catch(() => '');
    // The init script traces shell commands, so report recognized errors without echoing its logs.
    if (/failed to decrypt private key|PROVIDER_ADDRESS variable is empty/i.test(logs)) {
      throw new Error(
        'Provider init could not load the key. Verify the export password and reapply the Helm values.',
        { cause: error },
      );
    }
    if (/insufficient funds|insufficient fee|not enough funds/i.test(logs)) {
      throw new Error(
        'Provider init reported insufficient funds or fees. Check the provider balance in Step 4.',
        { cause: error },
      );
    }
    throw error;
  }
  const config = await readConfig();
  const akash = new AkashService(undefined, { name: config.network, grpcEndpoint: config.grpc });
  await akash.getProviderRegistration(provider);
  return `Provider rollout is ready and registered on ${config.network}`;
}

async function checkProviderListeners() {
  const sockets = await command('ss', ['-H', '-ltn']);
  const listeners = new Set(
    sockets.split('\n').flatMap((line) => {
      const local = line.trim().split(/\s+/)[3];
      const endpoint = local?.match(/^(.*):(\d+)$/);
      if (!endpoint || /^(127\.|\[?::1\]?$|\[?::ffff:127\.)/i.test(endpoint[1]!)) return [];
      return [endpoint[2]];
    }),
  );
  const missing = ['8443', '8444'].filter((port) => !listeners.has(port));
  if (missing.length) {
    throw new Error(
      `No listener outside loopback on TCP ${missing.join(', ')}. Check the LAN port forward.`,
    );
  }
  return 'TCP 8443 and 8444 listen outside loopback. Verify access from the tenant PC.';
}

export function checkProviderSetup(provider = '') {
  const directory = join(homedir(), 'akash-lab');
  const checks = [
    {
      label: 'Step 1. Configure the Kubernetes cluster on the provider PC',
      docs: 'guides/provider-cluster/#step-1-configure-the-kubernetes-cluster-on-the-provider-pc',
      run: checkCluster,
    },
    {
      label: 'Step 2. Prepare Kubernetes and install the Akash operators',
      docs: 'guides/provider-cluster/#step-2-prepare-kubernetes-and-install-the-akash-operators',
      run: checkOperators,
    },
    {
      label: 'Step 3. Check Akash connection',
      docs: 'guides/provider-cluster/#step-3-check-akash-connection',
      run: checkNetwork,
    },
    {
      label: 'Step 4. Create and fund the provider wallet',
      docs: 'guides/provider-service/#step-4-create-and-fund-the-provider-wallet-optional',
      run: () => checkWallet(directory, provider),
    },
    {
      label: 'Step 5. Create the provider configuration',
      docs: 'guides/provider-service/#step-5-create-the-provider-configuration',
      run: () => checkHelmValues(directory, provider),
    },
    {
      label: 'Step 6. Install and verify the provider',
      docs: 'guides/provider-service/#step-6-install-and-verify-the-provider',
      run: () => checkProviderService(provider),
    },
    {
      label: 'Step 7. Expose provider API',
      docs: 'guides/provider-network/#step-7-expose-provider-api',
      run: checkProviderListeners,
    },
  ];
  return runLeaseChecks(checks, provider ? undefined : 'the claim’s Akash provider address');
}
