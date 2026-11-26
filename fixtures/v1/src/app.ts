export const release = {
  version: '1.0.0',
  channel: 'old',
} as const;

export function buildId(): string {
  return 'old-build-0001';
}
