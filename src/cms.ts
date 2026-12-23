import {
  CmsApiError,
  CmsClient,
  CmsNotConfiguredError,
  type CmsPage,
} from '@lionrockjs/worker-cms-plugin';
import { PLUGIN_ID } from './constants';
import type { Viewer } from './permissions';
import type { ContentMeta, PluginEnv } from './types';

/** The CMS masked this page's name and contact details. No real slug holds asterisks. */
export const isHidden = (page: CmsPage): boolean => page.slug === '***';

/** Real contact details are for `viewer` alone, and only when they may see them. */
export function cmsClient(env: PluginEnv, viewer: Viewer): CmsClient {
  return new CmsClient({
    cmsUrl: env.CMS_URL,
    pluginSecret: env.PLUGIN_SECRET,
    pluginId: PLUGIN_ID,
    fetcher: (input, init) => {
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(viewerHeaders(viewer))) headers.set(name, value);
      // Every call carries the plugin secret, so a redirect is never followed.
      return fetch(input, { ...init, headers, redirect: 'manual' });
    },
  });
}

function viewerHeaders(viewer: Viewer): Record<string, string> {
  return {
    ...(viewer.id ? { 'x-acting-user-id': viewer.id } : {}),
    ...(viewer.id && viewer.token ? { 'x-acting-user-token': viewer.token } : {}),
    ...(viewer.canRevealPii ? {} : { 'x-mask-style': 'partial' }),
  };
}

export async function contentMeta(env: PluginEnv): Promise<ContentMeta> {
  const body = await cmsJson<Partial<ContentMeta>>(env, 'GET', '/content-meta');
  const pageTypes = strings(body.page_types);
  const languages = strings(body.languages);
  const defaultLanguage = typeof body.default_language === 'string' && body.default_language
    ? body.default_language
    : languages[0] ?? 'mis';
  return {
    page_types: pageTypes,
    languages: languages.length ? languages : [defaultLanguage],
    default_language: defaultLanguage,
  };
}

/** Every page the picker offers. Partly hidden names are enough to pick one by. */
export async function listReadablePages(
  env: PluginEnv,
  meta: ContentMeta,
  viewer: Viewer,
): Promise<CmsPage[]> {
  const cms = cmsClient(env, { ...viewer, canRevealPii: false });
  const results = await Promise.all(meta.page_types.map(async (pageType) => {
    const { pages } = await cms.list(pageType, { limit: 500 });
    return pages;
  }));
  return results.flat().sort((left, right) =>
    left.page_type?.localeCompare(right.page_type ?? '')
      || left.name.localeCompare(right.name)
      || left.id - right.id);
}

export async function updatePageLect(
  env: PluginEnv,
  pageId: number,
  lect: Record<string, unknown>,
  viewer: Viewer,
): Promise<CmsPage> {
  const path = `/pages/${pageId}`;
  const body = await cmsJson<{ page: CmsPage }>(
    env,
    'PATCH',
    path,
    { lect, version_action: 'theme-editor' },
    viewer,
  );
  return body.page;
}

async function cmsJson<T>(
  env: PluginEnv,
  method: string,
  path: string,
  body?: unknown,
  viewer?: Viewer,
): Promise<T> {
  if (!env.CMS_URL || !env.PLUGIN_SECRET) throw new CmsNotConfiguredError();
  const response = await fetch(`${env.CMS_URL.replace(/\/+$/, '')}/__cms${path}`, {
    method,
    headers: {
      'x-plugin-id': PLUGIN_ID,
      'x-plugin-secret': env.PLUGIN_SECRET,
      ...(viewer ? viewerHeaders(viewer) : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  if (!response.ok) {
    const error = await response.json<{ error?: string }>()
      .then((value) => value.error || 'error')
      .catch(() => 'error');
    throw new CmsApiError(response.status, error, method, path);
  }
  return response.json<T>();
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((entry): entry is string => typeof entry === 'string' && !!entry.trim()))];
}
