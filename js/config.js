export function resolveBackupEndpoint(hostname = '') {
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return '/backup-api';
  }
  return '';
}

export const BACKUP_ENDPOINT = resolveBackupEndpoint(
  typeof globalThis !== 'undefined' && globalThis.location
    ? globalThis.location.hostname
    : ''
);
