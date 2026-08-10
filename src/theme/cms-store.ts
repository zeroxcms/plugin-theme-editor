import { CmsApiError, CmsNotConfiguredError } from '@lionrockjs/worker-cms-plugin';
import { PLUGIN_ID } from '../constants';
import type { PluginEnv } from '../types';
import { themeContentType } from './files';
import {
  themePrefix,
  type BinaryWritableThemeStore,
  type ThemeScope,
} from './store';

interface ThemeFileListResponse {
  objects?: Array<{ key?: unknown }>;
  delimited_prefixes?: unknown;
  truncated?: unknown;
  cursor?: unknown;
}

/**
 * Theme files stored by the CMS that authenticated this tenant.
 *
 * The plugin deliberately does not bind the host's MEDIA_BUCKET. CMS_URL and
 * PLUGIN_SECRET have already been derived from the authenticated tenant by
 * tenantClientEnv(), so each request reaches that tenant's own host bucket.
 */
export class CmsThemeStore implements BinaryWritableThemeStore {
  private readonly prefix: string;

  constructor(
    private readonly env: PluginEnv,
    private readonly themeId: string,
    scope: ThemeScope = {},
  ) {
    this.prefix = themePrefix(scope);
  }

  async read(path: string): Promise<string> {
    const response = await this.call('GET', { key: this.key(path) });
    return response.text();
  }

  async readBytes(path: string): Promise<ArrayBuffer> {
    const response = await this.call('GET', { key: this.key(path) });
    return response.arrayBuffer();
  }

  async exists(path: string): Promise<boolean> {
    const response = await this.call('HEAD', { key: this.key(path) }, true);
    return response.status !== 404;
  }

  async write(path: string, content: string): Promise<void> {
    await this.call('PUT', { key: this.key(path) }, false, content, themeContentType(path));
  }

  async writeBytes(path: string, content: ArrayBuffer | ArrayBufferView): Promise<void> {
    const bytes = content instanceof ArrayBuffer
      ? content
      : Uint8Array.from(new Uint8Array(content.buffer, content.byteOffset, content.byteLength)).buffer;
    await this.call('PUT', { key: this.key(path) }, false, bytes, themeContentType(path));
  }

  async list(): Promise<string[]> {
    const base = this.themeKeyPrefix();
    const paths: string[] = [];
    let cursor = '';
    do {
      const body = await this.listPrefix(base, undefined, cursor);
      for (const object of body.objects ?? []) {
        if (typeof object.key === 'string' && object.key.startsWith(`${base.slice(0, -1)}/`)) {
          paths.push(object.key.slice(base.length - 1));
        }
      }
      cursor = typeof body.cursor === 'string' && body.cursor ? body.cursor : '';
      if (body.truncated !== true) cursor = '';
    } while (cursor);
    return [...new Set(paths)];
  }

  async listPrefix(prefix: string, delimiter?: string, cursor = ''): Promise<ThemeFileListResponse> {
    const response = await this.call('GET', {
      prefix,
      ...(delimiter ? { delimiter } : {}),
      ...(cursor ? { cursor } : {}),
    });
    return response.json() as Promise<ThemeFileListResponse>;
  }

  private themeKeyPrefix(): string {
    return `${this.prefix}${this.themeId}/`;
  }

  private key(path: string): string {
    return `${this.prefix}${this.themeId}${normalize(path)}`;
  }

  private async call(
    method: 'GET' | 'HEAD' | 'PUT',
    query: Record<string, string>,
    allowNotFound = false,
    body?: BodyInit | ArrayBuffer,
    contentType?: string,
  ): Promise<Response> {
    if (!this.env.CMS_URL || !this.env.PLUGIN_SECRET) throw new CmsNotConfiguredError();
    const url = new URL(`${this.env.CMS_URL.replace(/\/+$/, '')}/__cms/files`);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);

    const response = await fetch(url, {
      method,
      headers: {
        'x-plugin-id': PLUGIN_ID,
        'x-plugin-secret': this.env.PLUGIN_SECRET,
        ...(contentType ? { 'content-type': contentType } : {}),
      },
      ...(body === undefined ? {} : { body }),
    });
    if (response.ok || (allowNotFound && response.status === 404)) return response;

    const detail = await response.text().catch(() => '');
    let code = detail.replace(/\s+/g, ' ').trim().slice(0, 160) || 'error';
    try {
      const parsed = JSON.parse(detail) as { error?: unknown };
      if (typeof parsed.error === 'string' && parsed.error) code = parsed.error;
    } catch {
      // Keep the bounded text as the error code for a non-JSON host response.
    }
    throw new CmsApiError(response.status, code, method, '/files');
  }
}

/** Lists theme folder prefixes from the authenticated host media bucket. */
export async function cmsThemeIds(env: PluginEnv, scope: ThemeScope = {}): Promise<string[]> {
  if (!env.CMS_URL || !env.PLUGIN_SECRET) return [];
  const prefix = themePrefix(scope);
  const store = new CmsThemeStore(env, '', scope);
  const response = await store.listPrefix(prefix, '/');
  const prefixes = Array.isArray(response.delimited_prefixes)
    ? response.delimited_prefixes.filter((value): value is string => typeof value === 'string')
    : [];
  return [...new Set(prefixes.map((value) => value.slice(prefix.length).replace(/\/$/, '')))]
    .filter((value) => /^[a-z0-9][a-z0-9-]*$/.test(value) && value !== 't')
    .sort();
}

function normalize(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  if (normalized.includes('..') || normalized.includes('\\')) throw new Error('Invalid theme path');
  return normalized;
}
