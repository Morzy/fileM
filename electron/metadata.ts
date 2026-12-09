import type { Metadata, LLMCandidate } from './storage-types';
export function mergeCandidate(current: Metadata, candidate: LLMCandidate): Metadata {
  const next = {
    ...current,
    tags: [...current.tags],
    extra: {
      ...current.extra
    }
  };
  for (const key of ['title', 'company', 'password', 'description'] as const) {if (!current[key] && candidate.metadata[key]) {next[key] = candidate.metadata[key]!;}}
  if (!current.tags.length && candidate.metadata.tags) {next.tags = candidate.metadata.tags;}
  for (const [k, v] of Object.entries(candidate.metadata.extra || {})) {if (!Object.hasOwn(next.extra, k)) {Object.defineProperty(next.extra, k, {
    value: v,
    enumerable: true,
    writable: true,
    configurable: true
  });}}
  return next;
}
