export function resolveBackupEndpoint(hostname = '') {
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return '/backup-api';
  }
  // 公開先で開いたときだけ、本物の置き場へ送る
  if (hostname === 'tngmshr.github.io') {
    return 'https://mainichi-diary-backup.tngmshr.workers.dev';
  }
  return '';
}

export const BACKUP_ENDPOINT = resolveBackupEndpoint(
  typeof globalThis !== 'undefined' && globalThis.location
    ? globalThis.location.hostname
    : ''
);
