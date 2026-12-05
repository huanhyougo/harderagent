import { randomUUID } from 'node:crypto';
import type { RequirementDefinition } from '@harderagent/contracts';
import type { Store } from '../apps/server/src/store.ts';

export function definition(requestId: string, value: string | number = 3.3, key = 'power.input'): RequirementDefinition {
  return { key, name: key === 'power.input' ? '输入电压' : '测试需求', moduleKey: key === 'design.scope' ? null : 'power', category: key === 'design.scope' ? 'scope' : 'electrical',
    value, unit: typeof value === 'number' ? 'V' : null, originalText: String(value), conditions: '',
    source: { kind: 'user_edit', referenceId: requestId, quote: String(value), page: null, formula: null, inputItemIds: [] },
    locked: true, acceptance: 'specified', verification: 'unverified', verificationMethod: 'unspecified' };
}

export function setRequirement(store: Store, projectId: string, value: string | number, key = 'design.scope') {
  const requestId = randomUUID();
  return store.requirements.patch(projectId, { requestId, baseRevision: store.project(projectId).revision,
    changes: [{ operation: 'upsert', item: definition(requestId, value, key) }] });
}
