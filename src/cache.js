import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Deterministic JSON stringify (sorted object keys, recursive). */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/** Cache key from the semantically relevant request fields (stream flag excluded). */
export function cacheKey(body) {
  const pick = {
    model: body.model,
    system: body.system,
    messages: body.messages,
    tools: body.tools,
    tool_choice: body.tool_choice,
    max_tokens: body.max_tokens,
    temperature: body.temperature,
    top_p: body.top_p,
    top_k: body.top_k,
    thinking: body.thinking,
    stop_sequences: body.stop_sequences,
  };
  return crypto.createHash('sha256').update(stableStringify(pick)).digest('hex');
}

/** LRU + TTL response cache with optional JSON persistence. */
export class ResponseCache {
  constructor({ ttlMs = 600000, maxEntries = 500, dir = null, persist = false } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.dir = dir;
    this.persist = persist && !!dir;
    this.map = new Map(); // key -> { expires, value }
    this._saveTimer = null;
    if (this.persist) this._load();
  }

  get file() {
    return this.dir ? path.join(this.dir, 'response-cache.json') : null;
  }

  get size() {
    return this.map.size;
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expires <= Date.now()) {
      this.map.delete(key);
      this._scheduleSave();
      return undefined;
    }
    // LRU bump
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { expires: Date.now() + this.ttlMs, value });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    this._scheduleSave();
  }

  clear() {
    this.map.clear();
    this._scheduleSave();
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const data = JSON.parse(raw);
      const now = Date.now();
      for (const [key, entry] of data.entries || []) {
        if (entry && entry.expires > now) this.map.set(key, entry);
      }
    } catch {
      /* no cache file yet */
    }
  }

  _scheduleSave() {
    if (!this.persist || this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        fs.mkdirSync(this.dir, { recursive: true });
        const tmp = `${this.file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ entries: [...this.map.entries()] }));
        fs.renameSync(tmp, this.file);
      } catch {
        /* persistence is best-effort */
      }
    }, 2000);
    this._saveTimer.unref?.();
  }
}
