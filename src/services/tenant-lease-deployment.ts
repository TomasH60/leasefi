import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { dataDirectory, json } from './config-service.js';
import { deploy, type DeliveryWindow } from './deploy-workflow.js';
import { newDeploymentSequence } from './deployment-binding.js';
import type { TenantLeaseDeploymentAction } from './tenant-lease-checks.js';
import { TenantService, sequence } from './tenant-service.js';

export interface LeaseDeployment {
  dseq: string;
  network: string;
  file: string;
}

function deploymentPath(leaseId: string) {
  // Keep the storage path used by earlier CLI versions so saved deployments can resume.
  return join(dataDirectory(), 'order-deployments', `${leaseId}.json`);
}

export async function readLeaseDeployment(leaseId: string): Promise<LeaseDeployment | undefined> {
  try {
    const record = JSON.parse(await readFile(deploymentPath(leaseId), 'utf8')) as LeaseDeployment;
    sequence(record.dseq);
    if (!record.network || !record.file) throw new Error('Invalid saved lease deployment.');
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

export function selectLeaseDeployment(action: TenantLeaseDeploymentAction): LeaseDeployment {
  return {
    // Keep automatically chosen sequences distinct from the unix-second convention in the guide.
    dseq: action.dseq || newDeploymentSequence(),
    network: action.config.network,
    file: resolve(action.file),
  };
}

async function saveLeaseDeployment(leaseId: string, record: LeaseDeployment) {
  const path = deploymentPath(leaseId);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(temporary, `${json(record)}\n`, { flag: 'wx', mode: 0o600 });
  try {
    await link(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        'This lease already has a deployment sequence. Rerun lease status to inspect it.',
        {
          cause: error,
        },
      );
    }
    throw error;
  } finally {
    await unlink(temporary);
  }
}

export async function deployTenantLease(
  leaseId: string,
  action: TenantLeaseDeploymentAction,
  record: LeaseDeployment,
  previous: LeaseDeployment | undefined,
  log: (line: string) => void,
  beforeManifests: () => void,
  slot?: DeliveryWindow,
) {
  if (!previous) await saveLeaseDeployment(leaseId, record);
  const service = new TenantService(action.config, log);
  try {
    return await deploy(service, {
      file: record.file,
      dseq: record.dseq,
      provider: action.provider,
      deposit: action.deposit,
      resume: action.resume,
      timeout: 300,
      expectedOwner: action.owner,
      expectedHash: action.hash,
      beforeManifests,
      ...(slot ? { slot } : {}),
    });
  } finally {
    await service.dispose();
  }
}
