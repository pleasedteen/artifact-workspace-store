export const release = {
  version: '2.0.0',
  channel: 'new',
} as const;

export function buildId(): string {
  return 'new-build-0002';
}
