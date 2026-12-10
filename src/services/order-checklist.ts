export interface OrderStep {
  label: string;
  docs: string;
  state: 'complete' | 'failed' | 'pending';
  detail?: string;
  substeps?: OrderStep[];
}

type CheckResult = Pick<OrderStep, 'state' | 'detail' | 'substeps'>;

export async function runOrderChecks(
  checks: { label: string; docs: string; run: () => Promise<string | CheckResult> }[],
  blockedBy?: string,
): Promise<OrderStep[]> {
  const steps: OrderStep[] = [];
  for (const { label, docs, run } of checks) {
    if (blockedBy) {
      steps.push({ label, docs, state: 'pending', detail: `Blocked by ${blockedBy}` });
      continue;
    }
    let result: CheckResult;
    try {
      const value = await run();
      result = typeof value === 'string' ? { state: 'complete', detail: value } : value;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      result = { state: 'failed', detail: error.message };
    }
    steps.push({ label, docs, ...result });
    if (result.state !== 'complete') blockedBy = /^Step \d+/.exec(label)?.[0] ?? label;
  }
  return steps;
}
