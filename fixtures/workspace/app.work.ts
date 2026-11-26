export const release = {
  version: '1.0.0-hotfix',
  channel: 'duty-offline',
} as const;

export function buildId(): string {
  return 'workspace-hotfix-777';
}
