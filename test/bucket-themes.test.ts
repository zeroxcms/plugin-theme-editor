import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearPluginStateCache, clearTenantCache, tenantRef } from '@lionrockjs/worker-cms-plugin';
import { cmsState, themeOverridesKey } from './cms-state';
import worker from '../src/index';
import { availableThemes, themeStore } from '../src/themes';
import { deleteBucketTheme, isWritable } from '../src/theme/store';
import type { PluginEnv } from '../src/types';

const SECRET = 'theme-editor-test-secret';
const plugin = worker as { fetch(request: Request, env: PluginEnv): Promise<Response> };

function views(): Fetcher {
  return {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      try {
        const root = url.pathname.startsWith('/theme/')
          ? `./fixtures${url.pathname}`
          : `../views${url.pathname}`;
        const path = fileURLToPath(new URL(root, import.meta.url).href);
        return new Response(await readFile(path), { headers: { 'content-type': 'text/plain' } });
      } catch {
        return new Response('not found', { status: 404 });
      }
    },
  } as Fetcher;
}

function catalogViews(
  catalog: Array<Record<string, string>>,
  files: Record<string, string>,
): Fetcher {
  return {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      if (url.pathname === '/theme-catalog.json') {
        return Response.json({ themes: catalog });
      }
      const body = files[url.pathname];
      return body === undefined
        ? new Response('not found', { status: 404 })
        : new Response(body, { headers: { 'content-type': url.pathname.endsWith('.json') ? 'application/json' : 'text/plain' } });
    },
  } as Fetcher;
}

/**
 * In-memory R2, keyed exactly as the bucket is: `<theme-id>/<path>`. The bucket
 * is the theme root, so a top-level folder is a theme.
 */
function bucket(seed: Record<string, string | Uint8Array> = {}): R2Bucket & { store: Map<string, string | Uint8Array> } {
  const store = new Map(Object.entries(seed));
  return {
    store,
    get: async (key: string) => {
      if (!store.has(key)) return null;
      const value = store.get(key)!;
      return {
        text: async () => typeof value === 'string' ? value : new TextDecoder().decode(value),
        arrayBuffer: async () => typeof value === 'string'
          ? new TextEncoder().encode(value).buffer
          : value.slice().buffer,
      };
    },
    head: async (key: string) => store.has(key) ? {} : null,
    put: async (key: string, value: string | ArrayBuffer | ArrayBufferView) => {
      if (typeof value === 'string') store.set(key, value);
      else if (value instanceof ArrayBuffer) store.set(key, new Uint8Array(value));
      else store.set(key, new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice());
    },
    // R2 accepts one key or a batch; a delete of many is one call.
    delete: async (key: string | string[]) => {
      for (const entry of Array.isArray(key) ? key : [key]) store.delete(entry);
    },
    list: async ({ prefix = '', delimiter }: { prefix?: string; delimiter?: string } = {}) => {
      const keys = [...store.keys()].filter((key) => key.startsWith(prefix));
      if (!delimiter) {
        return { objects: keys.map((key) => ({ key })), delimitedPrefixes: [], truncated: false };
      }
      const prefixes = new Set<string>();
      for (const key of keys) {
        const rest = key.slice(prefix.length);
        const cut = rest.indexOf(delimiter);
        if (cut >= 0) prefixes.add(`${prefix}${rest.slice(0, cut + 1)}`);
      }
      return { objects: [], delimitedPrefixes: [...prefixes], truncated: false };
    },
  } as unknown as R2Bucket & { store: Map<string, string> };
}

const PAGE_TEMPLATE = JSON.stringify({
  layout: 'default',
  sections: {
    hero: { type: 'hero', settings: { title: '{{ page.blocks[0].title }}' } },
    cta: { type: 'cta', settings: {} },
  },
  order: ['hero', 'cta'],
}, null, 2);

function themeFiles(id: string): Record<string, string> {
  return {
    [`${id}/theme-manifest.json`]: JSON.stringify({
      name: id === 'studio-minimal' ? 'Studio Minimal' : '',
      templates: [{ id: 'page', label: 'Page', path: '/templates/page.json', format: 'json' }],
      files: ['/templates/page.json'],
    }),
    [`${id}/templates/page.json`]: PAGE_TEMPLATE,
    [`${id}/assets/site.css`]: 'body { color: rebeccapurple; }',
  };
}

/** Re-keys a theme fixture under a tenant's prefix. */
function prefixed(prefix: string, files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).map(([key, value]) => [`${prefix}${key}`, value]));
}

function env(overrides: Partial<PluginEnv> = {}): PluginEnv {
  return {
    VIEWS: views(),
    CMS_URL: 'https://cms.example.com',
    PLUGIN_SECRET: SECRET,
    THEME_ID: 'example-theme',
    THEME_SITE_TITLE: 'Preview site',
    // Tests exercise the pre-multi-tenant install unless they say otherwise;
    // it is the one that keeps unprefixed keys.
    CMS_TENANT_LEGACY: '1',
    ...overrides,
  };
}

function adminRequest(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set('x-plugin-secret', SECRET);
  headers.set('x-cms-user', JSON.stringify({ id: '42', role: 'editor' }));
  return new Request(`https://plugin.example.com${path}`, { ...init, headers });
}

function kv(seed: Record<string, string> = {}): KVNamespace & { store: Map<string, string> } {
  const store = new Map(Object.entries(seed));
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => void store.set(key, value),
    delete: async (key: string) => void store.delete(key),
    list: async ({ prefix = '' }: { prefix?: string } = {}) => ({
      keys: [...store.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  } as unknown as KVNamespace & { store: Map<string, string> };
}

/** The host's plugin-state store — where the override layer now lives. */
let state = cmsState();

/**
 * Installs the CMS stub. The override layer is read on nearly every editor
 * path, so these need the host answering even when they ask it nothing else.
 */
async function mockThemeFiles(
  media: R2Bucket & { store: Map<string, string | Uint8Array> },
  url: URL,
  init: RequestInit,
): Promise<Response> {
  const method = init.method ?? 'GET';
  const key = url.searchParams.get('key');
  if (method === 'PUT' && key) {
    const bytes = await new Response(init.body as BodyInit).arrayBuffer();
    await media.put(key, bytes);
    return Response.json({ ok: true, key, size: bytes.byteLength });
  }
  if ((method === 'GET' || method === 'HEAD') && key) {
    const value = media.store.get(key);
    if (value === undefined) return new Response('not found', { status: 404 });
    if (method === 'HEAD') return new Response(null, { status: 200 });
    return new Response(
      typeof value === 'string' ? value : value.slice().buffer,
      { headers: { 'content-type': 'application/octet-stream' } },
    );
  }
  if (method === 'GET') {
    const prefix = url.searchParams.get('prefix') ?? 'themes/';
    const delimiter = url.searchParams.get('delimiter');
    const keys = [...media.store.keys()].filter((entry) => entry.startsWith(prefix));
    if (delimiter === '/') {
      const delimitedPrefixes = new Set<string>();
      for (const entry of keys) {
        const rest = entry.slice(prefix.length);
        const cut = rest.indexOf('/');
        if (cut >= 0) delimitedPrefixes.add(`${prefix}${rest.slice(0, cut + 1)}`);
      }
      return Response.json({ objects: [], delimited_prefixes: [...delimitedPrefixes], truncated: false });
    }
    return Response.json({
      objects: keys.map((entry) => ({ key: entry })),
      delimited_prefixes: [],
      truncated: false,
    });
  }
  return Response.json({ error: 'method_not_allowed' }, { status: 405 });
}

function mockCms(media?: R2Bucket & { store: Map<string, string | Uint8Array> }): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === '/__cms/files') {
      return media
        ? mockThemeFiles(media, url, init)
        : Response.json({ error: 'theme_files_unavailable' }, { status: 501 });
    }
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const hosted = state.handle(url, init.method ?? 'GET', body);
    if (hosted) return hosted;
    return Response.json({ page_types: ['home'], languages: ['en'], default_language: 'en' });
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  clearTenantCache();
  clearPluginStateCache();
  state = cmsState();
});

describe('bucket-backed themes', () => {
  it('uses the host media bucket under the isolated themes prefix', async () => {
    const ref = await tenantRef('https://cms.example.com');
    const MEDIA_BUCKET = bucket(prefixed(`themes/t/${ref}/`, themeFiles('portfolio')));
    mockCms(MEDIA_BUCKET);
    const pluginEnv = env({
      CMS_TENANT_REF: ref,
      CMS_TENANT_LEGACY: undefined,
    });

    const themes = await availableThemes(pluginEnv);
    expect(themes.map((theme) => theme.id)).toEqual(['portfolio']);

    const store = themeStore(pluginEnv, themes[0]);
    expect(await store.read('/templates/page.json')).toBe(PAGE_TEMPLATE);
    await (store as unknown as { write(path: string, content: string): Promise<void> })
      .write('/templates/extra.json', '{}');
    expect(MEDIA_BUCKET.store.has(`themes/t/${ref}/portfolio/templates/extra.json`)).toBe(true);
  });

  it('keeps legacy-only themes readable while the media bucket is primary', async () => {
    const ref = await tenantRef('https://cms.example.com');
    const MEDIA_BUCKET = bucket(prefixed(`themes/t/${ref}/`, themeFiles('portfolio')));
    const THEMES = bucket(prefixed(`t/${ref}/`, {
      ...themeFiles('portfolio'),
      ...themeFiles('legacy-only'),
    }));
    const pluginEnv = env({
      THEMES,
      CMS_TENANT_REF: ref,
      CMS_TENANT_LEGACY: undefined,
    });
    mockCms(MEDIA_BUCKET);

    const themes = await availableThemes(pluginEnv);
    expect(themes.map((theme) => theme.id)).toEqual(['portfolio', 'legacy-only']);
    expect(themes.find((theme) => theme.id === 'portfolio')?.bucketSource).toBe('media');
    const legacy = themes.find((theme) => theme.id === 'legacy-only');
    expect(legacy?.bucketSource).toBe('legacy');
    expect(await themeStore(pluginEnv, legacy!).read('/templates/page.json')).toBe(PAGE_TEMPLATE);
  });

  it('reads the theme library from the bucket, one folder per theme', async () => {
    const THEMES = bucket({ ...themeFiles('example-theme'), ...themeFiles('studio-minimal') });
    const themes = await availableThemes(env({ THEMES }));

    expect(themes.map((theme) => theme.id)).toEqual(['example-theme', 'studio-minimal']);
    expect(themes.every((theme) => theme.storage === 'bucket')).toBe(true);
    // A theme names itself in its own manifest, so the bucket stays the registry.
    expect(themes.find((theme) => theme.id === 'studio-minimal')?.name).toBe('Studio Minimal');
    expect(themes.find((theme) => theme.id === 'example-theme')?.name).toBe('Example Theme');
  });

  it('lists multiple local catalog themes beside multiple bucket themes', async () => {
    const VIEWS = catalogViews(
      [
        { id: 'local-one', assetPrefix: '/themes/local-one', name: 'Local One' },
        { id: 'local-two', assetPrefix: '/themes/local-two', name: 'Local Two' },
      ],
      {
        '/themes/local-one/theme-manifest.json': JSON.stringify({ name: 'Local One' }),
        '/themes/local-one/templates/page.json': PAGE_TEMPLATE,
        '/themes/local-one/assets/site.css': 'local-one',
        '/themes/local-two/theme-manifest.json': JSON.stringify({ name: 'Local Two' }),
        '/themes/local-two/templates/page.json': PAGE_TEMPLATE,
        '/themes/local-two/assets/site.css': 'local-two',
      },
    );
    const themes = await availableThemes(env({ VIEWS, THEMES: bucket(themeFiles('remote')) }));

    expect(themes.map((theme) => theme.id)).toEqual(['remote', 'local-one', 'local-two']);
    const local = themes.find((theme) => theme.id === 'local-two');
    expect(local).toMatchObject({
      storage: 'asset',
      assetPrefix: '/themes/local-two',
      source: 'Local .dist/views/themes/local-two',
    });
    expect(await themeStore(env({ VIEWS }), local!).read('/assets/site.css')).toBe('local-two');
  });

  it('keeps two tenants apart even when their themes share an id', async () => {
    // One bucket serves every connected CMS and R2 has no per-prefix access
    // control, so the key prefix IS the boundary: without it, two tenants that
    // clone repositories of the same name overwrite each other's theme.
    const one = await tenantRef('https://one.example.com');
    const two = await tenantRef('https://two.example.com');
    const THEMES = bucket({
      ...prefixed(`t/${one}/`, themeFiles('portfolio')),
      ...prefixed(`t/${two}/`, themeFiles('portfolio')),
      ...prefixed(`t/${two}/`, themeFiles('studio-minimal')),
    });

    const first = await availableThemes(env({
      THEMES,
      CMS_TENANT_REF: one,
      CMS_TENANT_LEGACY: undefined,
    }));
    expect(first.map((theme) => theme.id)).toEqual(['portfolio']);

    const second = await availableThemes(env({
      THEMES,
      CMS_TENANT_REF: two,
      CMS_TENANT_LEGACY: undefined,
    }));
    expect(second.map((theme) => theme.id)).toEqual(['portfolio', 'studio-minimal']);
  });

  it('writes a tenant theme under its own prefix', async () => {
    const ref = await tenantRef('https://one.example.com');
    const THEMES = bucket(prefixed(`t/${ref}/`, themeFiles('portfolio')));
    const pluginEnv = env({ THEMES, CMS_TENANT_REF: ref, CMS_TENANT_LEGACY: undefined });
    const [theme] = await availableThemes(pluginEnv);

    const store = themeStore(pluginEnv, theme);
    if (!isWritable(store)) throw new Error('a bucket-backed theme must be writable');
    await store.write('/templates/page.json', '{}');

    expect(THEMES.store.has(`t/${ref}/portfolio/templates/page.json`)).toBe(true);
    expect(THEMES.store.has('portfolio/templates/page.json')).toBe(false);
  });

  it('leaves the pre-multi-tenant install on its unprefixed keys', async () => {
    // The env-fallback tenant predates the prefix, so its existing themes must
    // stay reachable — and the reserved `t/` namespace must not look like one.
    const THEMES = bucket({
      ...themeFiles('example-theme'),
      ...prefixed('t/abc123/', themeFiles('someone-elses')),
    });
    const themes = await availableThemes(env({ THEMES }));
    expect(themes.map((theme) => theme.id)).toEqual(['example-theme']);
  });

  it('falls back to the staged development theme with no bucket', async () => {
    const themes = await availableThemes(env());
    expect(themes).toHaveLength(1);
    expect(themes[0]).toMatchObject({ id: 'example-theme', storage: 'asset' });
    // An asset bundle is immutable at runtime, so that theme cannot be written.
    expect(isWritable(themeStore(env(), themes[0]))).toBe(false);
  });

  it('does not invent a development theme in a clean production build', async () => {
    const VIEWS = {
      fetch: async () => new Response('not found', { status: 404 }),
    } as unknown as Fetcher;

    expect(await availableThemes(env({ THEMES: bucket(), VIEWS }))).toEqual([]);
  });

  it('gives a bucket theme a writable store', async () => {
    const THEMES = bucket(themeFiles('example-theme'));
    const pluginEnv = env({ THEMES });
    const [theme] = await availableThemes(pluginEnv);
    const store = themeStore(pluginEnv, theme);

    expect(isWritable(store)).toBe(true);
    expect(await store.read('/templates/page.json')).toBe(PAGE_TEMPLATE);
    expect(await store.exists('/templates/missing.json')).toBe(false);
  });

  it('serves CSS from the selected bucket theme with a stylesheet MIME type', async () => {
    const THEMES = bucket({
      ...themeFiles('example-theme'),
      ...themeFiles('studio-minimal'),
    });
    const response = await plugin.fetch(
      adminRequest('/__plugin/admin/theme/assets/site.css?theme=studio-minimal'),
      env({ THEMES, CMS_URL: undefined }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/css');
    expect(await response.text()).toBe('body { color: rebeccapurple; }');
  });

  it('includes newly uploaded Liquid files when the manifest is stale', async () => {
    const THEMES = bucket({
      ...themeFiles('example-theme'),
      // Simulate a checkout push that added a partial but did not regenerate
      // the manifest left by an earlier plugin upload.
      'example-theme/snippets/price-row.liquid': '<li class="price-row">{{ service.name }}</li>',
    });

    const response = await plugin.fetch(
      adminRequest('/__plugin/admin/preview/bundle?theme=example-theme'),
      env({ THEMES, CMS_URL: undefined }),
    );

    expect(response.status).toBe(200);
    const bundle = await response.json() as Record<string, string>;
    expect(bundle['/snippets/price-row.liquid']).toContain('price-row');
    expect(bundle['/theme-manifest.json']).toBeUndefined();
  });

  it('serves binary assets without decoding them as UTF-8', async () => {
    const THEMES = bucket({
      ...themeFiles('example-theme'),
      'example-theme/assets/logo.png': new Uint8Array([0, 1, 255, 128]),
    });
    const response = await plugin.fetch(
      adminRequest('/__plugin/admin/theme/assets/logo.png?theme=example-theme'),
      env({ THEMES }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([0, 1, 255, 128]);
  });

  it('uploads a theme folder into the bucket', async () => {
    const THEMES = bucket();
    const response = await plugin.fetch(
      adminRequest('/__plugin/admin/upload?theme=studio-minimal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          '/templates/page.json': PAGE_TEMPLATE,
          '/sections/hero.liquid': '<section></section>',
          // Paths from an upload decide bucket keys, so traversal is refused.
          '/../escape.json': 'nope',
        }),
      }),
      env({ THEMES, CMS_URL: undefined }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      theme: 'studio-minimal',
      written: 2,
    });
    expect(THEMES.store.get('studio-minimal/templates/page.json')).toBe(PAGE_TEMPLATE);
    expect([...THEMES.store.keys()].some((key) => key.includes('..'))).toBe(false);
  });

  it('uploads binary files from a base64 envelope and excludes repository files', async () => {
    const THEMES = bucket();
    const response = await plugin.fetch(
      adminRequest('/__plugin/admin/upload?theme=studio-minimal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          '/templates/page.json': PAGE_TEMPLATE,
          '/assets/logo.png': { encoding: 'base64', content: 'AAH/gA==' },
          // A legacy plain string is deliberately rejected for binary files;
          // callers must use the base64 envelope above.
          '/assets/bad.jpg': 'not-binary-safe',
          '/.git/config': 'must-not-land',
          '/package.json': '{}',
        }),
      }),
      env({ THEMES, CMS_URL: undefined }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, written: 2 });
    expect(THEMES.store.get('studio-minimal/assets/logo.png')).toBeInstanceOf(Uint8Array);
    expect([...(THEMES.store.get('studio-minimal/assets/logo.png') as Uint8Array)]).toEqual([0, 1, 255, 128]);
    expect(THEMES.store.has('studio-minimal/assets/bad.jpg')).toBe(false);
    expect(THEMES.store.has('studio-minimal/.git/config')).toBe(false);
    expect(THEMES.store.has('studio-minimal/package.json')).toBe(false);
  });

  it('publishes overrides into the bucket and clears them', async () => {
    const THEMES = bucket(themeFiles('example-theme'));
    mockCms();
    // Seeded in the pre-migration KV namespace, so this also covers an install
    // whose pending edits predate the move to the host: they are adopted on
    // read, used, and the old namespace drains.
    const THEME_OVERRIDES = kv({
      [`sections:${await tenantRef('https://cms.example.com')}:example-theme:page`]: JSON.stringify({
        hidden: ['cta'],
        settings: { hero: { title: '{{ page.blocks[0].eyebrow }}' } },
      }),
    });

    const response = await plugin.fetch(
      adminRequest('/__plugin/admin/publish', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({ theme: 'example-theme' }),
      }),
      env({ THEMES, THEME_OVERRIDES }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      // Nothing to push: this theme did not come from a repository.
      pushed: false,
      published: [{ template: 'page', changes: ['order: removed cta', expect.stringContaining('hero.title')] }],
    });

    // The Worker wrote the theme's own file — the thing an asset binding makes
    // impossible.
    const written = JSON.parse(THEMES.store.get('example-theme/templates/page.json') as string);
    expect(written.order).toEqual(['hero']);
    expect(written.sections.hero.settings.title).toBe('{{ page.blocks[0].eyebrow }}');
    // The hidden section keeps its definition, so showing it again is putting
    // the key back rather than rebuilding it.
    expect(written.sections.cta).toBeDefined();
    // Cleared from the host, and drained from the namespace it was adopted out of.
    expect(state.store.has(themeOverridesKey('example-theme'))).toBe(false);
    expect(THEME_OVERRIDES.store.size).toBe(0);
  });

  it('deletes a theme with its pending edits, and nothing else', async () => {
    const THEMES = bucket({ ...themeFiles('example-theme'), ...themeFiles('studio-minimal') });
    mockCms();
    state = cmsState({
      [themeOverridesKey('example-theme')]: { page: { hidden: ['cta'], settings: {} } },
      // Another theme's edits are a separate key and must survive.
      [themeOverridesKey('studio-minimal')]: { page: { hidden: ['hero'], settings: {} } },
    });

    const response = await plugin.fetch(
      adminRequest('/__plugin/admin/delete', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({ theme: 'example-theme', confirm_id: 'example-theme' }),
      }),
      env({ THEMES }),
    );
    expect(response.status).toBe(200);
    expect((await response.json() as { message: string }).message).toContain('Deleted');

    expect([...THEMES.store.keys()].some((key) => key.startsWith('example-theme/'))).toBe(false);
    expect([...THEMES.store.keys()].some((key) => key.startsWith('studio-minimal/'))).toBe(true);
    // Overrides are keyed by theme id, so leaving them would hand a theme
    // later cloned under this id the deleted one's hidden sections.
    expect(state.store.has(themeOverridesKey('example-theme'))).toBe(false);
    expect(state.store.has(themeOverridesKey('studio-minimal'))).toBe(true);
  });

  it('will not delete without the theme id typed back', async () => {
    const THEMES = bucket(themeFiles('example-theme'));
    const response = await plugin.fetch(
      adminRequest('/__plugin/admin/delete', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({ theme: 'example-theme', confirm_id: 'wrong' }),
      }),
      env({ THEMES }),
    );
    expect(response.status).toBe(400);
    // The confirm dialog is a browser behavior the request never sees, so a
    // stray POST must not be enough on its own.
    expect(THEMES.store.has('example-theme/templates/page.json')).toBe(true);
  });

  it('refuses to delete a theme the deploy owns rather than the bucket', async () => {
    const response = await plugin.fetch(
      adminRequest('/__plugin/admin/delete', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({ theme: 'example-theme', confirm_id: 'example-theme' }),
      }),
      env(),
    );
    expect(response.status).toBe(400);
    expect((await response.json() as { message: string }).message).toContain('asset bundle');
  });

  it('deletes only inside the tenant that asked', async () => {
    // The prefix is rebuilt from the scope rather than taken from the caller,
    // so a delete cannot reach across tenants even when the theme ids match.
    const one = await tenantRef('https://one.example.com');
    const two = await tenantRef('https://two.example.com');
    const THEMES = bucket({
      ...prefixed(`t/${one}/`, themeFiles('portfolio')),
      ...prefixed(`t/${two}/`, themeFiles('portfolio')),
      // The pre-multi-tenant install's own unprefixed theme of the same name.
      ...themeFiles('portfolio'),
    });

    const removed = await deleteBucketTheme(THEMES, 'portfolio', { tenantRef: one });
    expect(removed).toBe(3);

    expect([...THEMES.store.keys()].some((key) => key.startsWith(`t/${one}/portfolio/`))).toBe(false);
    expect([...THEMES.store.keys()].some((key) => key.startsWith(`t/${two}/portfolio/`))).toBe(true);
    expect(THEMES.store.has('portfolio/templates/page.json')).toBe(true);
  });

  it('explains a theme with no templates instead of redirecting to itself', async () => {
    // A theme repository has no manifest — it is a build product — so a clone
    // that did not generate one leaves a theme with no templates. The editor
    // used to answer that by redirecting to the URL it was already on.
    const THEMES = bucket({
      'website/theme-manifest.json': JSON.stringify({ repo: { owner: 'o', repo: 'website' } }),
      'website/templates/page.json': PAGE_TEMPLATE,
    });
    vi.stubGlobal('fetch', async () => Response.json({
      page_types: ['home'], languages: ['en'], default_language: 'en',
    }));

    const response = await plugin.fetch(
      adminRequest('/__plugin/admin/editor?theme=website'),
      env({ THEMES }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    const data = await response.json() as { heading: string; message: string };
    expect(data.heading).toContain('has no templates');
    expect(data.message).toContain('templates/');
  });

  it('refuses to publish a theme served from the immutable asset bundle', async () => {
    const response = await plugin.fetch(
      adminRequest('/__plugin/admin/publish', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ theme: 'example-theme' }),
      }),
      env(),
    );
    expect(response.status).toBe(409);
    const payload = await response.json() as { message: string };
    expect(payload.message).toContain('theme:apply');
  });
});
