import { DurableObject } from 'cloudflare:workers';
import { handleBackupRequest } from './index.js';
import { createBucketAdapter, createSqliteStore } from './sqlite-store.js';

// space ごとの控えを SQLite に保存する Durable Object
export class DiaryBackupStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = createSqliteStore(ctx.storage);
  }

  head(key) {
    return this.store.head(key);
  }

  get(key) {
    return this.store.get(key);
  }

  putIfAbsent(key, bytes) {
    return this.store.putIfAbsent(key, bytes);
  }

  list(options) {
    return this.store.list(options);
  }
}

export default {
  async fetch(request, env = {}) {
    try {
      const nextEnv = {
        ...env,
        BACKUP_BUCKET: env.BACKUP_STORE ? createBucketAdapter(env.BACKUP_STORE) : undefined
      };
      return await handleBackupRequest(request, nextEnv);
    } catch {
      // 中身・URL・鍵をログに出さない
      const headers = new Headers({
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      const allowedOrigin = typeof env.ALLOWED_ORIGIN === 'string' ? env.ALLOWED_ORIGIN.trim() : '';
      const origin = request.headers.get('Origin');
      if (origin && allowedOrigin && origin === allowedOrigin) {
        headers.set('Access-Control-Allow-Origin', allowedOrigin);
        headers.set('Vary', 'Origin');
      }
      return new Response('Internal Server Error', { status: 500, headers });
    }
  }
};
