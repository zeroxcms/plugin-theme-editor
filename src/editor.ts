import {
  adminView,
  CmsApiError,
  CmsNotConfiguredError,
  redirect,
  type CmsPage,
} from '@lionrockjs/worker-cms-plugin';
import { ADMIN_BASE, PLUGIN_ID } from './constants';
import { actingUser, actingUserId, forbidden, viewerFor, type ThemeEditorAccess, type Viewer } from './permissions';
import { cmsClient, contentMeta, isHidden, listReadablePages, updatePageLect } from './cms';
import { themeBundle } from './theme/bundle';
import {
  applyEditorFields,
  blockChoices,
  editorFields,
  selectedBlockFrom,
} from './editor-model';
import { themeRuntimeSettings } from './theme/renderer';
import { applyOverridesToTemplate, publishCommitMessage } from './theme/publish';
import { buildThemeManifest } from './theme/manifest';
import { schemaFields, sectionSchema } from './theme/schema';
import {
  GitHubClient,
  GitHubError,
  parseRepo,
  repoFromFullName,
  repoFromUrl,
  type GitHubRepo,
} from './theme/github';
import {
  disconnectGitHubApp,
  githubAccess,
  githubAppDashboard,
  githubInstallUrl,
} from './theme/github-app';
import { deleteBucketTheme, isReservedThemeId, isWritable } from './theme/store';
import { isBinaryThemePath, isThemeFilePath } from './theme/files';

import {
  allTemplateOverrides,
  addTemplateSection,
  clearTemplateOverrides,
  clearThemeOverrides,
  deleteTemplateSection,
  MissingOverrideStoreError,
  setSectionOrder,
  setSectionHidden,
  setSectionSettings,
  templateOverrides,
} from './theme/overrides';
import {
  availableSectionTypes,
  selectThemeTemplate,
  templatePageTypeResources,
  templateSections,
  themeTemplates,
} from './theme/templates';
import {
  availableThemes,
  bucketThemeStore,
  themeEditorHref,
  themeFromId,
  themeStorageConfigured,
  themeScope,
  themeStore,
  type ThemeDefinition,
} from './themes';
import type { PluginEnv, ThemePageResourceCollection } from './types';

export { ADMIN_BASE, PLUGIN_ID };

export async function handleThemeEditorAdmin(
  request: Request,
  env: PluginEnv,
  url: URL,
  access: ThemeEditorAccess,
): Promise<Response> {
  const rest = url.pathname.replace(/^\/__plugin\/admin\/?/, '');
  const segments = rest.split('/').filter(Boolean);
  const section = segments[0] || 'themes';

  if (section === 'themes') {
    if (!access.canView) return forbidden();
    return themesDashboard(env, url, access);
  }

  if (section === 'add') {
    if (!access.canEdit) return forbidden();
    return addThemePage(env, url);
  }

  if (section === 'preview') {
    if (!access.canView) return forbidden();
    const theme = await themeFromId(env, url.searchParams.get('theme'));
    if (!theme) return new Response('Theme not found.', { status: 404 });
    if (segments[1] === 'bundle') {
      return Response.json(await themeBundle(env, theme), {
        headers: { 'cache-control': 'no-store' },
      });
    }
    if (segments[1] === 'data') return previewData(env, url, theme, viewerFor(request));
    return preview(theme);
  }

  if (section === 'visibility') {
    if (!access.canEdit) return forbidden();
    if (request.method !== 'POST') return redirect(`${ADMIN_BASE}/editor`);
    return toggleSectionVisibility(request, env);
  }

  if (section === 'section-order') {
    if (!access.canEdit) return forbidden();
    if (request.method !== 'POST') return redirect(`${ADMIN_BASE}/editor`);
    return reorderTemplateSections(request, env);
  }

  if (section === 'section-add') {
    if (!access.canEdit) return forbidden();
    if (request.method !== 'POST') return redirect(`${ADMIN_BASE}/editor`);
    return addSectionToTemplate(request, env);
  }

  if (section === 'section-delete') {
    if (!access.canEdit) return forbidden();
    if (request.method !== 'POST') return redirect(`${ADMIN_BASE}/editor`);
    return deleteSectionFromTemplate(request, env);
  }

  // The bindings panel for one section, as JSON. It is composed from the
  // theme's own `{% schema %}`, which the browser has no copy of — without
  // this the editor could only reach it by loading the whole page again, so
  // switching to Schema, or moving between sections while in it, threw away
  // the client-side selection and reloaded.
  if (section === 'section-schema') {
    if (!access.canView) return forbidden();
    return sectionSchemaPanel(env, url, access, viewerFor(request));
  }

  // Read and clear the override layer. A Worker cannot write to the theme's
  // own files, so `npm run theme:apply` runs on the machine that can, reads
  // this, writes the templates, and clears what it applied.
  if (section === 'overrides') {
    const theme = await themeFromId(env, url.searchParams.get('theme'));
    if (!theme) return new Response('Theme not found.', { status: 404 });
    if (segments[1] === 'clear') {
      if (!access.canEdit) return forbidden();
      if (request.method !== 'POST') return new Response('POST required.', { status: 405 });
      return clearOverrides(request, env, theme);
    }
    if (!access.canView) return forbidden();
    const templates = await themeTemplates(env, theme, themeStore(env, theme));
    return Response.json({
      theme: theme.id,
      templates: await allTemplateOverrides(env, theme.id, templates.map((entry) => entry.id)),
    }, { headers: { 'cache-control': 'no-store' } });
  }

  // Publishing writes the override layer into the theme itself, which only a
  // bucket-backed theme allows — an asset binding is immutable at runtime, and
  // there `npm run theme:apply` does the same job from the machine that has
  // the theme checked out.
  // Uploading a theme folder into the bucket. `theme:sync --push` uses this,
  // so the same path works against local R2 in `wrangler dev` and the real
  // bucket in production.
  // Cloning a theme from GitHub and committing it back. Both go through the
  // Git Data API: a Worker has no git binary, and this makes a push atomic.
  if (section === 'github') {
    if (!access.canEdit) return forbidden();
    // Starting the GitHub installation is navigation, not a mutation. Keep it
    // outside the POST-only actions so the dashboard can use a link: a form
    // submission that redirects to github.com is blocked by the CMS's
    // `form-action 'self'` policy.
    if (segments[1] === 'connect') {
      return request.method === 'GET' || request.method === 'POST'
        ? connectGitHubApp(request, env)
        : redirect(ADMIN_BASE);
    }
    if (request.method !== 'POST') return redirect(ADMIN_BASE);
    if (segments[1] === 'disconnect') return disconnectGitHub(request, env);
    return segments[1] === 'push'
      ? pushThemeToGitHub(request, env)
      : cloneThemeFromGitHub(request, env);
  }

  if (section === 'delete') {
    if (!access.canEdit) return forbidden();
    if (request.method !== 'POST') return redirect(ADMIN_BASE);
    return deleteTheme(request, env);
  }

  if (section === 'upload') {
    if (!access.canEdit) return forbidden();
    if (request.method !== 'POST') return new Response('POST required.', { status: 405 });
    return uploadTheme(request, env, url);
  }

  if (section === 'publish') {
    if (!access.canEdit) return forbidden();
    if (request.method !== 'POST') return redirect(`${ADMIN_BASE}/editor`);
    return publishTheme(request, env);
  }

  if (section === 'template-settings') {
    if (!access.canEdit) return forbidden();
    if (request.method !== 'POST') return redirect(`${ADMIN_BASE}/editor`);
    return saveTemplateSettings(request, env);
  }

  if (section === 'save') {
    if (!access.canEdit) return forbidden();
    if (request.method !== 'POST') return redirect(`${ADMIN_BASE}/editor`);
    return save(request, env);
  }

  if (section === 'editor') {
    if (!access.canView) return forbidden();
    const theme = await themeFromId(env, url.searchParams.get('theme'));
    if (!theme) return redirect(ADMIN_BASE);
    return editor(env, url, access, theme, actingUser(request), viewerFor(request));
  }

  return redirect(ADMIN_BASE);
}

async function themesDashboard(
  env: PluginEnv,
  url: URL,
  access: ThemeEditorAccess,
): Promise<Response> {
  // Repository names may be private. A view-only CMS user can see themes but
  // must not cause an installation token to be minted or receive GitHub
  // connection metadata in the client-view payload.
  const githubDashboard = access.canEdit
    ? githubAppDashboard(env)
    : Promise.resolve({
      configured: false,
      configurationMessage: '',
      connected: false,
      connection: null,
      repositories: [],
      error: '',
    });
  const [themes, github] = await Promise.all([
    availableThemes(env),
    githubDashboard,
  ]);
  return adminView(env.VIEWS, 'Theme Editor', 'themes', {
    title: 'Themes',
    description: 'Choose an available theme to preview and edit its CMS page content.',
    themes: themes.map((theme) => ({
      ...theme,
      editorHref: themeEditorHref(theme),
      canPush: Boolean(theme.repo),
      // Only a bucket theme is the editor's to remove; one served from the
      // asset bundle belongs to a deploy.
      // Host-backed themes intentionally have no delete API yet. Legacy
      // standalone themes retain their existing direct-bucket delete flow.
      canDelete: theme.storage === 'bucket' && theme.bucketSource === 'legacy',
    })),
    canEdit: access.canEdit,
    addThemeHref: `${ADMIN_BASE}/add`,
    hasGitHubToken: access.canEdit && Boolean(env.GITHUB_TOKEN),
    githubAppConfigured: github.configured,
    githubAppConfigurationMessage: github.configurationMessage,
    githubConnected: github.connected,
    githubAccount: github.connection?.accountLogin ?? '',
    githubAccountType: github.connection?.accountType ?? '',
    githubRepositorySelection: github.connection?.repositorySelection ?? '',
    githubManageHref: github.connection?.manageUrl ?? '',
    githubRepositories: github.repositories,
    githubError: github.error,
    githubConnectAction: `${ADMIN_BASE}/github/connect`,
    githubDisconnectAction: `${ADMIN_BASE}/github/disconnect`,
    cloneAction: `${ADMIN_BASE}/github`,
    pushAction: `${ADMIN_BASE}/github/push`,
    deleteAction: `${ADMIN_BASE}/delete`,
    flash: url.searchParams.get('flash') || '',
  });
}

/**
 * The browser can collect a path and theme id, but a Worker cannot read the
 * browser machine's filesystem. This page turns those values into commands
 * for the local checkout, keeping the actual import in the CLI where the
 * files are available. The same values are used for an R2 push.
 */
async function addThemePage(env: PluginEnv, url: URL): Promise<Response> {
  const sourcePath = (url.searchParams.get('source_path') ?? '').trim();
  const themeId = (url.searchParams.get('theme_id') ?? '').trim();
  const submitted = url.searchParams.has('source_path') || url.searchParams.has('theme_id');
  const validPath = sourcePath.startsWith('/') && !/[\r\n]/.test(sourcePath);
  const validId = /^[a-z0-9][a-z0-9-]*$/.test(themeId) && !isReservedThemeId(themeId);
  const valid = validPath && validId;
  const error = submitted && !valid
    ? 'Enter an absolute path and a lowercase theme id using letters, numbers, and dashes.'
    : '';
  const quotedPath = shellQuote(sourcePath);
  const quotedId = shellQuote(themeId);

  return adminView(env.VIEWS, 'Theme Editor', 'add', {
    title: 'Add theme',
    description: 'Prepare a local theme for development or import it into the CMS media bucket.',
    action: `${ADMIN_BASE}/add`,
    backHref: ADMIN_BASE,
    sourcePath,
    themeId,
    submitted,
    valid,
    error,
    localCommand: valid
      ? `THEME_SOURCE_DIR=${quotedPath} \\\nTHEME_ID=${quotedId} \\\nTHEME_LINK=1 \\\nnpm run theme:add && npm run dev:theme`
      : '',
    pushCommand: valid
      ? `THEME_SOURCE_DIR=${quotedPath} \\\nTHEME_ID=${quotedId} \\\nnpm run theme:push`
      : '',
  });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function editor(
  env: PluginEnv,
  url: URL,
  access: ThemeEditorAccess,
  theme: ThemeDefinition,
  user: { id: string; name: string },
  viewer: Viewer,
): Promise<Response> {
  const meta = await contentMeta(env);
  const pages = await listReadablePages(env, meta, viewer);
  let selectedPage = selectedPageFrom(url, pages);
  // The page being edited shows its real contact details to someone who may see them.
  if (selectedPage && isHidden(selectedPage) && viewer.canRevealPii) {
    selectedPage = await cmsClient(env, viewer).get(selectedPage.id);
  }
  const store = themeStore(env, theme);
  const templates = await themeTemplates(env, theme, store);
  const selectedTemplate = selectThemeTemplate(
    templates,
    url.searchParams.get('template'),
    selectedPage?.page_type ?? '',
  );
  // A theme with no usable template has nowhere better to send the reader:
  // redirecting to the editor is redirecting to this very URL, which is a
  // redirect loop rather than an error. Say what is wrong instead.
  if (!selectedTemplate) {
    return adminView(env.VIEWS, 'Theme Editor', 'error', {
      heading: `${theme.name} has no templates`,
      message: url.searchParams.get('template')
        ? `This theme declares no template named "${url.searchParams.get('template')}".`
        : 'Its manifest lists no templates, so there is nothing to render. A theme '
          + 'needs JSON or Liquid files under templates/; re-clone or re-upload it '
          + 'if that directory was missing when it landed.',
    });
  }
  const language = selectedLanguage(url, meta.languages, meta.default_language);
  const overrides = await templateOverrides(env, theme.id, selectedTemplate.id);
  const [sections, pendingOverrides, sectionTypes] = await Promise.all([
    templateSections(selectedTemplate, store, overrides),
    // Across every template, not just the selected one: publishing folds in
    // all of them, so the button has to speak for all of them.
    allTemplateOverrides(env, theme.id, templates.map((entry) => entry.id)),
    availableSectionTypes(store),
  ]);
  const pendingTemplateCount = Object.keys(pendingOverrides).length;
  const hidden = new Set(overrides.hidden);
  const sectionByBlock = new Map(sections
    .filter((entry) => entry.blockIndex !== null)
    .map((entry) => [entry.blockIndex as number, entry]));

  // The template is what says which sections a page has, so the list is drawn
  // from it. A section whose block the page has not been given yet still
  // belongs on it — that is exactly the section an editor needs to reach to
  // hide it, or to see what the theme would render there.
  const requestedSection = url.searchParams.get('section')?.trim() ?? '';
  const urlBlock = selectedBlockFrom(url, selectedPage);
  const activeSection = (requestedSection
    ? sections.find((entry) => entry.key === requestedSection)
    : urlBlock === null ? undefined : sectionByBlock.get(urlBlock)) ?? null;
  // Selecting a section selects the block it reads, when the page has one.
  const selectedBlock = urlBlock
    ?? blockIndexOnPage(selectedPage, activeSection?.blockIndex ?? null);

  const editorBase = themeEditorHref(theme, selectedTemplate.id);
  const pageHref = selectedPage
    ? `${editorBase}&page_id=${selectedPage.id}&language=${encodeURIComponent(language)}`
    : editorBase;
  const fields = selectedPage ? editorFields(selectedPage, meta.languages, language, selectedBlock) : [];
  const groups = fieldGroups(fields);
  const choices = selectedPage
    ? blockChoices(selectedPage, selectedBlock, editorBase, language)
    : [];
  const blockByIndex = new Map(choices.map((block) => [block.index, block]));
  const selectedType = activeSection?.type
    || (selectedBlock === null ? '' : blockByIndex.get(selectedBlock)?.type ?? '');
  const sectionRows = sections.map((entry) => {
    const block = entry.blockIndex === null ? undefined : blockByIndex.get(entry.blockIndex);
    return {
      key: entry.key,
      label: entry.label,
      type: entry.type,
      /** The block the template binds this section to, if the page has it. */
      blockIndex: block ? block.index : null,
      blockNumber: block ? block.index + 1 : 0,
      blockTitle: block?.label ?? '',
      hasBlock: Boolean(block),
      hidden: hidden.has(entry.key),
      selected: activeSection?.key === entry.key,
      href: `${pageHref}&section=${encodeURIComponent(entry.key)}`
        + `${block ? `&block=${block.index}` : ''}`,
    };
  });
  // Blocks the template reads through no declared section would otherwise have
  // no row, so they keep one of their own rather than becoming uneditable.
  const boundBlocks = new Set(sections.flatMap((entry) => entry.blockIndex === null
    ? []
    : [entry.blockIndex]));
  const orphanBlocks = choices.filter((block) => !boundBlocks.has(block.index));

  // Settings mode reads the section's own `{% schema %}`, so labels, controls,
  // and the Liquid a JSON template would bind come from the theme rather than
  // from the shape of whatever happens to be stored.
  // Both panels are rendered whichever mode is requested, so switching between
  // them is a client-side toggle rather than a page load.
  // A selected section the page has no block for has nothing in the values
  // panel, so it opens on its bindings rather than on an empty form.
  const missingBlock = activeSection !== null && selectedBlock === null;
  const schemaMode = missingBlock || url.searchParams.get('settings') === 'schema';
  const schema = selectedType ? await sectionSchema(store, selectedType) : null;
  // The schema panel edits the bindings of the selected template section, so it
  // needs that section's declared settings and any override. A section the page
  // has no block for still has both, which is why this no longer waits on one.
  const schemaSettings = schema
    ? schemaFields(
      schema,
      fields,
      selectedBlock ?? activeSection?.blockIndex ?? 0,
      language,
      activeSection?.settings ?? {},
      activeSection ? overrides.settings[activeSection.key] ?? {} : {},
    )
    : [];
  const modeHref = (mode: 'values' | 'schema'): string => `${editorBase}`
    + `${selectedPage ? `&page_id=${selectedPage.id}` : ''}`
    + `&language=${encodeURIComponent(language)}`
    + `${activeSection ? `&section=${encodeURIComponent(activeSection.key)}` : ''}`
    + `${selectedBlock === null ? '' : `&block=${selectedBlock}`}`
    + `${mode === 'schema' ? '&settings=schema' : ''}`;
  const selectedLabelKey = activeSection
    ? ''
    : selectedBlock === null
      ? 'plugins.theme-editor.editor.page_settings'
      : 'plugins.theme-editor.editor.block';

  return adminView(env.VIEWS, 'Theme Editor', 'editor', {
    title: theme.name,
    description: 'Preview a CMS page in the development theme, select a block, and edit its lect values.',
    themeId: theme.id,
    templateId: selectedTemplate.id,
    templates: templates.map((template) => ({
      id: template.id,
      label: template.label,
      selected: template.id === selectedTemplate.id,
    })),
    dashboardHref: ADMIN_BASE,
    canEdit: access.canEdit,
    canEditStructure: access.canEdit && selectedTemplate.format === 'json',
    // Presence and field highlighting reuse the CMS's own editing session for
    // this page, so someone in the native editor and someone here see each
    // other. The endpoints are the host's, on the same origin as this page —
    // the plugin never proxies them, so nothing here has to be trusted with a
    // second view of who is editing what.
    presenceUserId: user.id,
    presenceUserName: user.name,
    presencePageId: selectedPage ? String(selectedPage.id) : '',
    hasPresence: Boolean(selectedPage && user.id),
    // Publishing writes the override layer into the theme's own files, and —
    // for a theme that came from GitHub — commits them in the same step, so
    // the button says which of the two it is about to do.
    publishAction: `${ADMIN_BASE}/publish`,
    canPublish: access.canEdit && isWritable(store),
    pendingTemplates: pendingTemplateCount,
    hasPending: pendingTemplateCount > 0,
    publishTarget: theme.repo
      ? `${theme.repo.owner}/${theme.repo.repo}@${theme.repo.branch}`
      : '',
    pages: pages.map((page) => ({
      id: page.id,
      label: `${page.name} · ${page.page_type || 'default'}`,
      selected: page.id === selectedPage?.id,
    })),
    hasPages: pages.length > 0,
    visibilityAction: `${ADMIN_BASE}/visibility`,
    sectionOrderAction: `${ADMIN_BASE}/section-order`,
    sectionAddAction: `${ADMIN_BASE}/section-add`,
    sectionDeleteAction: `${ADMIN_BASE}/section-delete`,
    sectionTypes,
    hasSectionTypes: sectionTypes.length > 0,
    sections: sectionRows,
    hasSections: sectionRows.length > 0,
    orphanBlocks,
    hasOrphanBlocks: orphanBlocks.length > 0,
    selectedPage,
    // Still hidden from someone who may see it: this plugin needs its approval.
    revealType: selectedPage && viewer.canRevealPii && isHidden(selectedPage) ? selectedPage.page_type : '',
    pageHref,
    language,
    languages: meta.languages.map((code) => ({ code, selected: code === language })),
    pageSelected: selectedBlock === null && activeSection === null,
    pageSettingsHref: pageHref,
    selectedBlock,
    selectedSection: activeSection?.key ?? '',
    selectedLabel: activeSection?.label
      ?? (selectedBlock === null ? 'Page settings' : `Block ${selectedBlock + 1}`),
    selectedLabelKey,
    selectedBlockNumber: selectedBlock === null ? '' : String(selectedBlock + 1),
    selectedType,
    fieldGroups: groups,
    hasFields: fields.length > 0,
    /** Hides the Values mode, which such a section has nothing to put in. */
    missingBlock,
    schemaMode,
    schemaAction: `${ADMIN_BASE}/template-settings`,
    /** Where the browser re-reads the bindings panel when the selection moves. */
    sectionSchemaAction: `${ADMIN_BASE}/section-schema`,
    schemaSection: activeSection?.key ?? '',
    canEditSchema: access.canEdit && Boolean(activeSection),
    schemaName: schema?.name ?? '',
    schemaSettings,
    hasSchema: schemaSettings.length > 0,
    /** What the schema panel describes, so a stale one is not shown. */
    schemaBlock: selectedBlock === null ? '' : String(selectedBlock),
    valuesModeHref: modeHref('values'),
    schemaModeHref: modeHref('schema'),
    loadAction: `${ADMIN_BASE}/editor`,
    editorStateJson: selectedPage ? JSON.stringify({
      themeId: theme.id,
      templateId: selectedTemplate.id,
      pageId: selectedPage.id,
      lect: selectedPage.lect ?? {},
      languages: meta.languages,
      language,
      canEdit: access.canEdit,
      // The list is the template's, so composing a panel in the browser needs
      // the same section list the server drew it from.
      sections: sectionRows.map((entry) => ({
        key: entry.key,
        label: entry.label,
        type: entry.type,
        blockIndex: entry.blockIndex,
      })),
    }) : '{}',
    saveAction: `${ADMIN_BASE}/save`,
    assetHref: `${ADMIN_BASE}/assets/theme-editor.js`,
    previewAssetHref: `${ADMIN_BASE}/assets/theme-preview.js`,
    previewDataHref: selectedPage
      ? `${ADMIN_BASE}/preview/data?theme=${encodeURIComponent(theme.id)}&template=${encodeURIComponent(selectedTemplate.id)}&page_id=${selectedPage.id}&language=${encodeURIComponent(language)}${selectedBlock === null ? '' : `&block=${selectedBlock}`}`
      : '',
    previewBundleHref: `${ADMIN_BASE}/preview/bundle?theme=${encodeURIComponent(theme.id)}`,
    previewHref: selectedPage
      ? `${ADMIN_BASE}/preview?theme=${encodeURIComponent(theme.id)}&template=${encodeURIComponent(selectedTemplate.id)}&page_id=${selectedPage.id}&language=${encodeURIComponent(language)}${selectedBlock === null ? '' : `&block=${selectedBlock}`}`
      : '',
    flash: url.searchParams.get('flash') || '',
    nativeEditHref: selectedPage ? `/admin/pages/${selectedPage.id}/edit?editor=cms` : '',
  });
}

/**
 * An empty document for the editor page to draw into. It carries no script of
 * its own on purpose: the host strips every `<script>` from a plugin HTML
 * document and only restores approved ones inside a client view, so nothing
 * here could ever run. The renderer lives in the editor page instead and writes
 * the theme into this frame across the same origin.
 */
function preview(theme: ThemeDefinition): Response {
  // The frame's URL is stable across loads, so its stylesheet URL would be too
  // — and the theme behind it changes on every push. This shell is `no-store`
  // and rendered per request, so the stamp is new each time the frame loads.
  const revision = Date.now();
  return new Response(`<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Theme preview</title>
<link rel="stylesheet" href="${ADMIN_BASE}/theme/assets/site.css?theme=${encodeURIComponent(theme.id)}&amp;r=${revision}">
<style>.theme-preview-status{margin:0;padding:24px;font:500 14px/1.5 system-ui;color:#6b7280}</style>
</head>
<body>
<p class="theme-preview-status" data-theme-preview-status>Loading preview…</p>
</body>
</html>`, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-cms-frame': '1',
    },
  });
}

/** Everything the browser renderer needs to draw the page, as JSON. */
async function previewData(
  env: PluginEnv,
  url: URL,
  theme: ThemeDefinition,
  viewer: Viewer,
): Promise<Response> {
  const id = positiveInt(url.searchParams.get('page_id'));
  if (!id) return Response.json({ error: 'page_id required' }, { status: 400 });

  const cms = cmsClient(env, viewer);
  const [meta, page] = await Promise.all([contentMeta(env), cms.get(id)]);
  const store = themeStore(env, theme);
  const templates = await themeTemplates(env, theme, store);
  const selectedTemplate = selectThemeTemplate(
    templates,
    url.searchParams.get('template'),
    page.page_type ?? '',
  );
  if (!selectedTemplate) return Response.json({ error: 'template not found' }, { status: 404 });
  const resources = await templatePageTypeResources(selectedTemplate, store);
  const unreadable = resources.find((resource) => !meta.page_types.includes(resource.page_type));
  if (unreadable) {
    return Response.json({
      error: `template requests unavailable page type: ${unreadable.page_type}`,
    }, { status: 400 });
  }
  const language = selectedLanguage(url, meta.languages, meta.default_language);
  const selectedBlock = selectedBlockFrom(url, page);
  const [settingsResult, resourceResult] = await Promise.all([
    meta.page_types.includes('site_settings')
      ? cms.list('site_settings', { limit: 1 }).catch(() => ({ pages: [], total: 0 }))
      : Promise.resolve({ pages: [] as CmsPage[], total: 0 }),
    resources.length
      ? cms.listMany(resources)
      : meta.page_types.includes('news')
        ? cms.list('news', { limit: 12 })
          .then(({ pages }) => ({ pages_by_type: { news: { pages, groups: [] } } }))
          .catch(() => ({ pages_by_type: {} as Record<string, ThemePageResourceCollection> }))
        : Promise.resolve({ pages_by_type: {} as Record<string, ThemePageResourceCollection> }),
  ]);

  const renderContext = {
    page,
    settings: settingsResult.pages[0] ?? null,
    pages: [page],
    news: resourceResult.pages_by_type.news?.pages ?? [],
    pagesByType: resourceResult.pages_by_type,
    language,
    languages: meta.languages,
    defaultLanguage: meta.default_language,
    editorHref: `${themeEditorHref(theme, selectedTemplate.id)}&page_id=${page.id}&language=${encodeURIComponent(language)}`,
    selectedBlock,
  };
  const overrides = await templateOverrides(env, theme.id, selectedTemplate.id);
  return Response.json({
    context: renderContext,
    template: selectedTemplate,
    hidden: overrides.hidden,
    settingOverrides: overrides.settings,
    structure: { order: overrides.order, added: overrides.added, deleted: overrides.deleted },
    runtime: themeRuntimeSettings(env, theme.id),
  }, { headers: { 'cache-control': 'no-store' } });
}

/**
 * Section visibility is stored per theme template, so it applies to every page
 * that template renders — unlike the block values `save` writes, which belong
 * to one page.
 */
/**
 * The Schema panel's model for one section, without the rest of the editor.
 *
 * The editor page renders both panels, so switching between them is local —
 * but only for the selection the server rendered. Focusing another section in
 * the browser leaves the schema panel describing the previous one, and the
 * bindings come from the theme's `{% schema %}`, which the browser has no copy
 * of. This is how it gets one: same shape as the `schemaSettings` the page is
 * built with, so the client renders the identical panel.
 */
async function sectionSchemaPanel(
  env: PluginEnv,
  url: URL,
  access: ThemeEditorAccess,
  viewer: Viewer,
): Promise<Response> {
  const theme = await themeFromId(env, url.searchParams.get('theme'));
  if (!theme) return Response.json({ ok: false, message: 'Theme not found.' }, { status: 404 });

  const store = themeStore(env, theme);
  const templates = await themeTemplates(env, theme, store);
  const selectedTemplate = selectThemeTemplate(templates, url.searchParams.get('template'));
  if (!selectedTemplate) {
    return Response.json({ ok: false, message: 'Theme template not found.' }, { status: 404 });
  }

  const sectionKey = url.searchParams.get('section')?.trim() ?? '';
  const overrides = await templateOverrides(env, theme.id, selectedTemplate.id);
  const sections = await templateSections(selectedTemplate, store, overrides);
  const activeSection = sections.find((entry) => entry.key === sectionKey) ?? null;
  if (sectionKey && !activeSection) {
    return Response.json({ ok: false, message: 'Theme section not found.' }, { status: 404 });
  }

  const pageId = positiveInt(url.searchParams.get('page_id'));
  const meta = await contentMeta(env);
  const language = selectedLanguage(url, meta.languages, meta.default_language);
  // One page, not the whole readable list: this answers a panel switch, and a
  // page the caller cannot read simply yields no values to show beneath the
  // bindings rather than failing the request.
  const page = pageId ? await cmsClient(env, viewer).get(pageId).catch(() => null) : null;
  const requestedBlock = positiveOrZeroInt(url.searchParams.get('block'));
  const selectedBlock = blockIndexOnPage(page, requestedBlock ?? activeSection?.blockIndex ?? null);

  const selectedType = activeSection?.type ?? '';
  const schema = selectedType ? await sectionSchema(store, selectedType) : null;
  const fields = page ? editorFields(page, meta.languages, language, selectedBlock) : [];
  const schemaSettings = schema
    ? schemaFields(
      schema,
      fields,
      selectedBlock ?? activeSection?.blockIndex ?? 0,
      language,
      activeSection?.settings ?? {},
      activeSection ? overrides.settings[activeSection.key] ?? {} : {},
    )
    : [];

  return Response.json({
    ok: true,
    section: activeSection?.key ?? '',
    block: selectedBlock,
    schemaName: schema?.name ?? '',
    schemaSettings,
    hasSchema: schemaSettings.length > 0,
    // A section the page has no block for has no values to edit, so the client
    // knows to keep the Values tab out of reach rather than offering an empty
    // form — the same rule the server-rendered page applies.
    missingBlock: activeSection !== null && selectedBlock === null,
    canEditSchema: access.canEdit && Boolean(activeSection),
  }, { headers: { 'cache-control': 'no-store' } });
}

async function toggleSectionVisibility(request: Request, env: PluginEnv): Promise<Response> {
  const form = await request.formData();
  const theme = await themeFromId(env, formString(form.get('theme')) || null);
  if (!theme) return new Response('Theme not found.', { status: 404 });

  const store = themeStore(env, theme);
  const templates = await themeTemplates(env, theme, store);
  const selectedTemplate = selectThemeTemplate(templates, formString(form.get('template')) || null);
  if (!selectedTemplate) return new Response('Theme template not found.', { status: 404 });

  // Only keys the template actually declares may be written, so a crafted post
  // cannot fill the override with junk the editor would then have to display.
  const sectionKey = formString(form.get('section'));
  const overrides = await templateOverrides(env, theme.id, selectedTemplate.id);
  const sections = await templateSections(selectedTemplate, store, overrides);
  if (!sections.some((entry) => entry.key === sectionKey)) {
    return new Response('Theme section not found.', { status: 404 });
  }

  const hide = formString(form.get('hidden')) === '1';
  let flash = hide ? `Hidden ${sectionKey}` : `Shown ${sectionKey}`;
  let hidden: string[] = [];
  try {
    hidden = await setSectionHidden(env, theme.id, selectedTemplate.id, sectionKey, hide);
  } catch (error) {
    if (!(error instanceof MissingOverrideStoreError)) throw error;
    if (acceptsJson(request)) {
      return Response.json({ ok: false, message: error.message }, { status: 503 });
    }
    flash = error.message;
  }

  // The editor page redraws the frame from this set, so a toggle costs no
  // reload of either the page or the preview.
  if (acceptsJson(request)) {
    return Response.json({ ok: true, section: sectionKey, hidden, message: flash });
  }

  // Deliberately no `block`: toggling visibility is not a request to edit that
  // block, and any block in the URL opens the settings panel over the list the
  // toggle was just used from.
  const pageId = positiveInt(form.get('page_id'));
  const language = formString(form.get('language')) || 'mis';
  const href = `${themeEditorHref(theme, selectedTemplate.id)}`
    + `${pageId ? `&page_id=${pageId}` : ''}`
    + `&language=${encodeURIComponent(language)}`
    + `&flash=${encodeURIComponent(flash)}`;
  return redirect(href);
}

/** Persists the sidebar's drag/drop sequence as a pending JSON `order` edit. */
async function reorderTemplateSections(request: Request, env: PluginEnv): Promise<Response> {
  const form = await request.formData();
  const theme = await themeFromId(env, formString(form.get('theme')) || null);
  if (!theme) return Response.json({ ok: false, message: 'Theme not found.' }, { status: 404 });

  const store = themeStore(env, theme);
  const templates = await themeTemplates(env, theme, store);
  const selectedTemplate = selectThemeTemplate(templates, formString(form.get('template')) || null);
  if (!selectedTemplate || selectedTemplate.format !== 'json') {
    return Response.json({ ok: false, message: 'JSON theme template not found.' }, { status: 404 });
  }

  const overrides = await templateOverrides(env, theme.id, selectedTemplate.id);
  const sections = await templateSections(selectedTemplate, store, overrides);
  let requested: unknown;
  try {
    requested = JSON.parse(formString(form.get('order')));
  } catch {
    requested = null;
  }
  const order = Array.isArray(requested)
    ? requested.filter((key): key is string => typeof key === 'string')
    : [];
  const declared = sections.map((entry) => entry.key);
  if (order.length !== declared.length
    || new Set(order).size !== order.length
    || order.some((key) => !declared.includes(key))) {
    return Response.json({ ok: false, message: 'Section order does not match this template.' }, { status: 400 });
  }

  const sourceOrder = Object.keys(overrides.added).length === 0
    ? (await templateSections(selectedTemplate, store)).map((entry) => entry.key)
    : [];
  const storedOrder = sourceOrder.length === order.length
    && sourceOrder.every((key, index) => key === order[index])
    ? []
    : order;

  try {
    const next = await setSectionOrder(env, theme.id, selectedTemplate.id, storedOrder);
    return Response.json({
      ok: true,
      order,
      added: next.added,
      message: 'Template section order updated.',
    });
  } catch (error) {
    if (!(error instanceof MissingOverrideStoreError)) throw error;
    return Response.json({ ok: false, message: error.message }, { status: 503 });
  }
}

/** Adds one of the theme's `sections/*.liquid` files to the selected template. */
async function addSectionToTemplate(request: Request, env: PluginEnv): Promise<Response> {
  const form = await request.formData();
  const theme = await themeFromId(env, formString(form.get('theme')) || null);
  if (!theme) return new Response('Theme not found.', { status: 404 });

  const store = themeStore(env, theme);
  const templates = await themeTemplates(env, theme, store);
  const selectedTemplate = selectThemeTemplate(templates, formString(form.get('template')) || null);
  if (!selectedTemplate || selectedTemplate.format !== 'json') {
    return new Response('JSON theme template not found.', { status: 404 });
  }

  const type = formString(form.get('type'));
  const available = await availableSectionTypes(store);
  if (!available.some((entry) => entry.type === type)) {
    return new Response('Theme section type not found.', { status: 404 });
  }

  const overrides = await templateOverrides(env, theme.id, selectedTemplate.id);
  const sections = await templateSections(selectedTemplate, store, overrides);
  const definition = JSON.parse(await store.read(selectedTemplate.path)) as unknown;
  const sourceSections = isRecord(definition) && isRecord(definition.sections)
    ? definition.sections
    : {};
  const used = new Set([...Object.keys(sourceSections), ...Object.keys(overrides.added)]);
  let key = type;
  for (let suffix = 2; used.has(key); suffix += 1) key = `${type}-${suffix}`;

  try {
    const next = await addTemplateSection(
      env,
      theme.id,
      selectedTemplate.id,
      key,
      type,
      sections.map((entry) => entry.key),
    );
    if (acceptsJson(request)) {
      return Response.json({ ok: true, key, type, order: next.order, added: next.added });
    }
  } catch (error) {
    if (!(error instanceof MissingOverrideStoreError)) throw error;
    if (acceptsJson(request)) {
      return Response.json({ ok: false, message: error.message }, { status: 503 });
    }
    const fallback = `${themeEditorHref(theme, selectedTemplate.id)}`
      + `&flash=${encodeURIComponent(error.message)}`;
    return redirect(fallback);
  }

  const pageId = positiveInt(form.get('page_id'));
  const language = formString(form.get('language')) || 'mis';
  return redirect(`${themeEditorHref(theme, selectedTemplate.id)}`
    + `${pageId ? `&page_id=${pageId}` : ''}`
    + `&language=${encodeURIComponent(language)}`
    + `&section=${encodeURIComponent(key)}&settings=schema`
    + `&flash=${encodeURIComponent(`Added ${key}`)}`);
}

/** Removes a section from the pending JSON template and its rendered order. */
async function deleteSectionFromTemplate(request: Request, env: PluginEnv): Promise<Response> {
  const form = await request.formData();
  const theme = await themeFromId(env, formString(form.get('theme')) || null);
  if (!theme) return new Response('Theme not found.', { status: 404 });

  const store = themeStore(env, theme);
  const templates = await themeTemplates(env, theme, store);
  const selectedTemplate = selectThemeTemplate(templates, formString(form.get('template')) || null);
  if (!selectedTemplate || selectedTemplate.format !== 'json') {
    return new Response('JSON theme template not found.', { status: 404 });
  }

  const sectionKey = formString(form.get('section'));
  const overrides = await templateOverrides(env, theme.id, selectedTemplate.id);
  const sections = await templateSections(selectedTemplate, store, overrides);
  if (!sections.some((entry) => entry.key === sectionKey)) {
    return new Response('Theme section not found.', { status: 404 });
  }

  const definition = JSON.parse(await store.read(selectedTemplate.path)) as unknown;
  const sourceOrder = isRecord(definition) && Array.isArray(definition.order)
    ? definition.order.filter((key): key is string => typeof key === 'string')
    : [];

  try {
    const next = await deleteTemplateSection(
      env, theme.id, selectedTemplate.id, sectionKey, sourceOrder,
    );
    if (acceptsJson(request)) {
      return Response.json({
        ok: true,
        key: sectionKey,
        order: next.order,
        added: next.added,
        deleted: next.deleted,
      });
    }
  } catch (error) {
    if (!(error instanceof MissingOverrideStoreError)) throw error;
    if (acceptsJson(request)) {
      return Response.json({ ok: false, message: error.message }, { status: 503 });
    }
    const fallback = `${themeEditorHref(theme, selectedTemplate.id)}`
      + `&flash=${encodeURIComponent(error.message)}`;
    return redirect(fallback);
  }

  const pageId = positiveInt(form.get('page_id'));
  const language = formString(form.get('language')) || 'mis';
  return redirect(`${themeEditorHref(theme, selectedTemplate.id)}`
    + `${pageId ? `&page_id=${pageId}` : ''}`
    + `&language=${encodeURIComponent(language)}`
    + `&flash=${encodeURIComponent(`Deleted ${sectionKey}`)}`);
}

/**
 * Writes what a template section's settings bind to. This edits the theme
 * template rather than the page, so unlike `save` it touches no CMS content —
 * the change applies to every page the template renders.
 */
/**
 * Writes every template's overrides into the theme's own files and clears what
 * was applied, so the theme becomes the only thing saying what it says.
 */
/** Reads a repository's theme directory into the bucket as a theme folder. */
async function cloneThemeFromGitHub(request: Request, env: PluginEnv): Promise<Response> {
  const form = await request.formData();
  const ready = await gitHubClient(env);
  if (ready instanceof Response) return ready;

  const url = formString(form.get('url'));
  const fromUrl = url ? repoFromUrl(url) : null;
  const fromSelection = repoFromFullName(formString(form.get('repository')));
  const requestedBranch = formString(form.get('branch'));
  const owner = formString(form.get('owner')) || fromSelection?.owner || fromUrl?.owner;
  const repoName = formString(form.get('repo')) || fromSelection?.repo || fromUrl?.repo;
  let branch = requestedBranch;
  if (!branch && fromSelection && owner && repoName) {
    try {
      branch = await ready.client.defaultBranch(owner, repoName);
    } catch (error) {
      return githubResult(request, false, gitHubMessage(error));
    }
  }
  const repo = parseRepo({
    owner,
    repo: repoName,
    branch,
    path: formString(form.get('path')),
  });
  if (!repo) return githubResult(request, false, 'Enter a GitHub repository, or paste its URL.');

  const themeId = (formString(form.get('theme_id')) || repo.repo).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(themeId)) {
    return githubResult(request, false, 'Theme id must be lowercase letters, numbers, and dashes.');
  }
  if (isReservedThemeId(themeId)) {
    return githubResult(request, false, `\`${themeId}\` is reserved; choose another theme id.`);
  }

  try {
    const files = await ready.client.readTheme(repo);
    if (files.length === 0) {
      return githubResult(request, false, `No theme files found under ${repo.path || 'the repository root'}.`);
    }

    if (!themeStorageConfigured(env)) return githubResult(request, false, 'No authenticated CMS theme-file API is available.');
    const store = bucketThemeStore(env, themeId);
    for (const file of files) {
      if (typeof file.content === 'string') await store.write(file.path, file.content);
      else await store.writeBytes(file.path, file.content);
    }
    // A theme repository has no manifest — it is a build product — so one is
    // generated from what arrived. Without it the theme lands with no
    // templates at all. The repo goes in too, so pushing needs no second setup.
    await store.write('/theme-manifest.json', buildThemeManifest(
      files.map((file) => file.path),
      {
        ...themeMetaFrom(files.find((file) => file.path === '/theme-manifest.json')?.content),
        repo,
      },
    ));
    return githubResult(request, true,
      `Cloned ${files.length} files from ${repo.owner}/${repo.repo}@${repo.branch} into ${themeId}.`);
  } catch (error) {
    return githubResult(request, false, gitHubMessage(error));
  }
}

/**
 * Removes a theme from the bucket, with its override layer.
 *
 * This deletes files and cannot be undone, so it asks for the theme id back
 * rather than acting on a single click: the confirm dialog is a browser
 * behavior the request never sees, and a stray POST to this path would
 * otherwise be enough. Nothing on GitHub is touched — a theme that came from a
 * repository can be cloned again, and one that did not is gone for good, which
 * is what the confirmation says.
 */
async function deleteTheme(request: Request, env: PluginEnv): Promise<Response> {
  const form = await request.formData();
  const theme = await themeFromId(env, formString(form.get('theme')) || null);
  if (!theme) return githubResult(request, false, 'Theme not found.');

  if (theme.storage === 'bucket' && theme.bucketSource === 'media') {
    return githubResult(
      request,
      false,
      'Host-backed theme deletion is not available through the host file API yet.',
    );
  }
  if (theme.storage !== 'bucket' || theme.bucketSource !== 'legacy' || !env.THEMES) {
    return githubResult(
      request,
      false,
      'This theme is served from the asset bundle, which a deploy owns rather than the editor.',
    );
  }
  if (formString(form.get('confirm_id')) !== theme.id) {
    return githubResult(request, false, `Type ${theme.id} to confirm deleting it.`);
  }

  const removed = await deleteBucketTheme(
    env.THEMES,
    theme.id,
    themeScope(env, 'legacy'),
  );
  // Best effort, and deliberately after the files: an override layer with no
  // theme is inert, while a theme whose files were kept because its overrides
  // could not be cleared would still be listed and still be broken.
  let overrides = 0;
  try {
    overrides = await clearThemeOverrides(env, theme.id);
  } catch (error) {
    console.warn(`Deleted theme ${theme.id} but could not clear its overrides:`, error);
  }

  return githubResult(
    request,
    true,
    `Deleted ${theme.name} (${removed} file(s)${overrides ? `, ${overrides} pending edit(s)` : ''}).`,
  );
}

/** Commits the theme's templates back to the repository it was cloned from. */
async function pushThemeToGitHub(request: Request, env: PluginEnv): Promise<Response> {
  const form = await request.formData();
  const ready = await gitHubClient(env);
  if (ready instanceof Response) return ready;

  const theme = await themeFromId(env, formString(form.get('theme')) || null);
  if (!theme) return githubResult(request, false, 'Theme not found.');
  if (!theme.repo) {
    return githubResult(request, false, 'This theme was not cloned from GitHub, so there is nowhere to push it.');
  }

  const store = themeStore(env, theme);
  const templates = await themeTemplates(env, theme, store);

  // Push commits what the bucket holds, which does not include edits still
  // sitting in the override layer. Pushing now would put a copy of the theme
  // WITHOUT them into the repository, and look like it had succeeded.
  const pending = await allTemplateOverrides(env, theme.id, templates.map((entry) => entry.id));
  if (Object.keys(pending).length > 0) {
    return githubResult(
      request,
      false,
      'This theme has editor changes that are not in the bucket yet. '
      + 'Publish first — publishing writes them into the theme and pushes in one commit.',
    );
  }

  const files = await Promise.all(templates.map(async (template) => ({
    path: template.path,
    content: await store.read(template.path),
  })));

  try {
    const sha = await ready.client.commit(
      theme.repo,
      files,
      formString(form.get('message')) || `Update theme templates from the CMS theme editor`,
    );
    return githubResult(request, true,
      `Pushed ${files.length} templates to ${theme.repo.owner}/${theme.repo.repo}@${theme.repo.branch} (${sha.slice(0, 7)}).`);
  } catch (error) {
    return githubResult(request, false, gitHubMessage(error));
  }
}

/** GitHub work needs either an App installation or a PAT, plus host file storage. */
async function gitHubClient(env: PluginEnv): Promise<{ client: GitHubClient } | Response> {
  if (!themeStorageConfigured(env)) {
    return Response.json({
      ok: false,
      message: 'No authenticated CMS theme-file API is available, so there is nowhere to put a cloned theme.',
    }, { status: 503 });
  }
  try {
    const access = await githubAccess(env);
    if (!access) {
      return Response.json({
        ok: false,
        message: 'Connect GitHub from the theme dashboard, or add `GITHUB_TOKEN` to this '
          + 'tenant\'s TENANTS KV `vars` (Contents: read and write).',
      }, { status: 503 });
    }
    return { client: new GitHubClient(access.token) };
  } catch (error) {
    return Response.json({
      ok: false,
      message: gitHubMessage(error),
    }, { status: 503 });
  }
}

async function connectGitHubApp(request: Request, env: PluginEnv): Promise<Response> {
  try {
    const location = await githubInstallUrl(env, actingUserId(request));
    return new Response(null, {
      status: 302,
      headers: { location, 'cache-control': 'no-store' },
    });
  } catch (error) {
    return githubResult(request, false, gitHubMessage(error));
  }
}

async function disconnectGitHub(request: Request, env: PluginEnv): Promise<Response> {
  await disconnectGitHubApp(env);
  return githubResult(
    request,
    true,
    'Disconnected GitHub from this CMS. The GitHub App remains installed until you remove it on GitHub.',
  );
}

function gitHubMessage(error: unknown): string {
  if (error instanceof GitHubError) return error.message;
  return error instanceof Error ? error.message : 'The GitHub request failed.';
}

function githubResult(request: Request, ok: boolean, message: string): Response {
  if (acceptsJson(request)) {
    return Response.json({ ok, message }, { status: ok ? 200 : 400 });
  }
  return redirect(`${ADMIN_BASE}?flash=${encodeURIComponent(message)}`);
}

/** A theme's own naming, when its repository happens to carry a manifest. */
function themeMetaFrom(existing: string | Uint8Array | undefined): Record<string, unknown> {
  if (typeof existing !== 'string') return {};
  try {
    const parsed = JSON.parse(existing ?? '{}') as unknown;
    if (!isRecord(parsed)) return {};
    const { name, description } = parsed;
    return {
      ...(typeof name === 'string' ? { name } : {}),
      ...(typeof description === 'string' ? { description } : {}),
    };
  } catch {
    return {};
  }
}

async function uploadTheme(request: Request, env: PluginEnv, url: URL): Promise<Response> {
  if (!themeStorageConfigured(env)) {
    return Response.json({
      ok: false,
      message: 'No authenticated CMS theme-file API or legacy theme bucket is available.',
    }, { status: 503 });
  }
  const themeId = (url.searchParams.get('theme') || '').trim();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(themeId) || isReservedThemeId(themeId)) {
    return Response.json({ ok: false, message: 'Invalid theme id.' }, { status: 400 });
  }

  const files = await request.json() as unknown;
  if (!isRecord(files)) {
    return Response.json({ ok: false, message: 'Expected a { path: source } object.' }, { status: 400 });
  }

  const store = bucketThemeStore(env, themeId);
  const written: string[] = [];
  let manifestMeta: Record<string, unknown> = {};
  for (const [path, source] of Object.entries(files)) {
    // Paths come from an upload, so they decide bucket keys: keep traversal,
    // repository metadata, and anything outside the theme contract out of
    // them. Binary files use the explicit base64 envelope below; accepting a
    // JSON string for an image would silently corrupt it.
    if (!isThemeFilePath(path)) continue;
    const decoded = decodeUploadedThemeFile(source, path);
    if (!decoded) continue;
    if (path === '/theme-manifest.json' && decoded.encoding === 'utf8') {
      manifestMeta = themeMetaFrom(decoded.content);
    }
    if (decoded.encoding === 'base64') {
      await store.writeBytes(path, decoded.bytes);
    } else {
      await store.write(path, decoded.content);
    }
    written.push(path);
  }
  // Regenerated from what actually landed, so an upload missing the manifest —
  // or carrying a stale one — still yields a usable theme. Authored metadata
  // such as name/description survives, while templates/files always reflect
  // the accepted upload paths.
  if (written.length > 0) {
    await store.write('/theme-manifest.json', buildThemeManifest(written, manifestMeta));
  }
  return Response.json({ ok: true, theme: themeId, written: written.length, paths: written.sort() });
}

type UploadedThemeFile =
  | string
  | { encoding?: unknown; content?: unknown };

function decodeUploadedThemeFile(value: unknown, path: string):
  | { encoding: 'utf8'; content: string }
  | { encoding: 'base64'; bytes: ArrayBuffer }
  | null {
  // Keep the legacy string form for text files, but never let a binary asset
  // be silently re-encoded as UTF-8. Binary uploads must use the explicit
  // base64 envelope so the original bytes survive the JSON transport.
  if (typeof value === 'string') {
    return isBinaryThemePath(path) ? null : { encoding: 'utf8', content: value };
  }
  if (!isRecord(value)) return null;
  const file = value as UploadedThemeFile & Record<string, unknown>;
  if (file.encoding === 'utf8' && typeof file.content === 'string') {
    return { encoding: 'utf8', content: file.content };
  }
  if (file.encoding === 'base64' && typeof file.content === 'string') {
    try {
      const binary = atob(file.content.replace(/\s/g, ''));
      const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      return { encoding: 'base64', bytes: bytes.buffer };
    } catch {
      return null;
    }
  }
  return null;
}

async function publishTheme(request: Request, env: PluginEnv): Promise<Response> {
  const form = await request.formData();
  const theme = await themeFromId(env, formString(form.get('theme')) || null);
  if (!theme) return Response.json({ ok: false, message: 'Theme not found.' }, { status: 404 });

  const store = themeStore(env, theme);
  if (!isWritable(store)) {
    return Response.json({
      ok: false,
      message: 'This theme is served from an immutable asset bundle. '
        + 'Connect a CMS with the theme-file API, or run `npm run theme:apply` where it is checked out.',
    }, { status: 409 });
  }

  const templates = await themeTemplates(env, theme, store);
  const overrides = await allTemplateOverrides(env, theme.id, templates.map((entry) => entry.id));

  // Pass one computes every new file without writing anything. The order of
  // what follows is load-bearing: commit, then write, then clear. Writing the
  // bucket first would be unrecoverable — the override layer replayed against
  // an already-applied template yields no changes, so a publish that failed to
  // push could never be retried, and the edits would be stranded as applied
  // locally but never committed.
  const pending: Array<{ templateId: string; path: string; content: string; changes: string[] }> = [];
  for (const [templateId, layer] of Object.entries(overrides)) {
    const template = templates.find((entry) => entry.id === templateId);
    if (!template || template.format !== 'json') continue;
    const { next, changes } = applyOverridesToTemplate(
      JSON.parse(await store.read(template.path)),
      layer,
    );
    if (changes.length === 0) continue;
    pending.push({
      templateId,
      path: template.path,
      content: `${JSON.stringify(next, null, 2)}\n`,
      changes,
    });
  }

  const published = pending.map(({ templateId, changes }) => ({ template: templateId, changes }));
  if (pending.length === 0) {
    return publishResult(request, { ok: true, theme: theme.id, published, pushed: false });
  }

  // A theme with no repository has nowhere to push, which is not a failure:
  // the bucket is what serves the site. A theme that HAS one must reach it,
  // because a silent skip would leave the repository behind without saying so.
  let commit = '';
  if (theme.repo) {
    const ready = await gitHubClient(env);
    if (ready instanceof Response) return ready;
    try {
      commit = await ready.client.commit(
        theme.repo,
        pending.map(({ path, content }) => ({ path, content })),
        publishCommitMessage(published),
      );
    } catch (error) {
      return publishResult(request, {
        ok: false,
        theme: theme.id,
        published: [],
        pushed: false,
        message: `Nothing was published: ${gitHubMessage(error)}`,
      }, 502);
    }
  }

  for (const { path, content } of pending) await store.write(path, content);
  // Cleared only once the theme itself says what these said, so a failure
  // anywhere above leaves the edits in the editor rather than losing them.
  for (const { templateId } of pending) await clearTemplateOverrides(env, theme.id, templateId);

  const target = theme.repo
    ? `${theme.repo.owner}/${theme.repo.repo}@${theme.repo.branch}`
    : '';
  return publishResult(request, {
    ok: true,
    theme: theme.id,
    published,
    pushed: !!commit,
    commit,
    message: commit
      ? `Published ${published.length} template(s) and pushed to ${target} (${commit.slice(0, 7)}).`
      : `Published ${published.length} template(s) to the CMS media bucket.`,
  });
}

/**
 * Publishing is reachable both from the editor form and from tooling that
 * sends `accept: application/json`, so it answers in whichever the caller
 * speaks — the same split `githubResult` makes.
 */
function publishResult(
  request: Request,
  body: {
    ok: boolean;
    theme: string;
    published: Array<{ template: string; changes: string[] }>;
    pushed: boolean;
    commit?: string;
    message?: string;
  },
  status = 200,
): Response {
  if (acceptsJson(request)) return Response.json(body, { status });
  return redirect(`${ADMIN_BASE}?flash=${encodeURIComponent(body.message ?? '')}`);
}

async function clearOverrides(
  request: Request,
  env: PluginEnv,
  theme: ThemeDefinition,
): Promise<Response> {
  const form = await request.formData();
  const store = themeStore(env, theme);
  const templates = await themeTemplates(env, theme, store);
  const templateId = formString(form.get('template'));
  if (!templates.some((entry) => entry.id === templateId)) {
    return Response.json({ ok: false, message: 'Theme template not found.' }, { status: 404 });
  }
  try {
    await clearTemplateOverrides(env, theme.id, templateId);
  } catch (error) {
    if (!(error instanceof MissingOverrideStoreError)) throw error;
    return Response.json({ ok: false, message: error.message }, { status: 503 });
  }
  return Response.json({ ok: true, template: templateId });
}

async function saveTemplateSettings(request: Request, env: PluginEnv): Promise<Response> {
  const form = await request.formData();
  const theme = await themeFromId(env, formString(form.get('theme')) || null);
  if (!theme) return new Response('Theme not found.', { status: 404 });

  const store = themeStore(env, theme);
  const templates = await themeTemplates(env, theme, store);
  const selectedTemplate = selectThemeTemplate(templates, formString(form.get('template')) || null);
  if (!selectedTemplate) return new Response('Theme template not found.', { status: 404 });

  const sectionKey = formString(form.get('section'));
  const overrides = await templateOverrides(env, theme.id, selectedTemplate.id);
  const sections = await templateSections(selectedTemplate, store, overrides);
  const target = sections.find((entry) => entry.key === sectionKey);
  if (!target) return new Response('Theme section not found.', { status: 404 });

  // Only what the section's schema declares may be written, so a crafted post
  // cannot introduce settings the section does not have.
  const schema = await sectionSchema(store, target.type);
  const allowed = new Set((schema?.settings ?? []).map((setting) => setting.id));
  const settings: Record<string, string> = {};
  for (const [name, value] of form.entries()) {
    if (!name.startsWith('setting:') || typeof value !== 'string') continue;
    const id = name.slice('setting:'.length);
    if (!allowed.has(id)) continue;
    const binding = value.trim();
    // Only what differs from the theme's own template is stored. Recording a
    // binding the theme already declares would freeze it, so a later edit to
    // the theme file would be masked by an override saying the same thing.
    if (binding && binding !== target.settings[id]) settings[id] = binding;
  }

  let message = `Updated ${sectionKey} bindings`;
  let saved: Record<string, string> = settings;
  try {
    const next = await setSectionSettings(env, theme.id, selectedTemplate.id, sectionKey, settings);
    saved = next.settings[sectionKey] ?? {};
  } catch (error) {
    if (!(error instanceof MissingOverrideStoreError)) throw error;
    if (acceptsJson(request)) {
      return Response.json({ ok: false, message: error.message }, { status: 503 });
    }
    message = error.message;
  }

  if (acceptsJson(request)) {
    // The whole map goes back so the preview can be redrawn from it directly.
    const next = await templateOverrides(env, theme.id, selectedTemplate.id);
    return Response.json({
      ok: true,
      section: sectionKey,
      settings: saved,
      settingOverrides: next.settings,
      message,
    });
  }

  const pageId = positiveInt(form.get('page_id'));
  const language = formString(form.get('language')) || 'mis';
  const block = positiveOrZeroInt(form.get('block'));
  return redirect(`${themeEditorHref(theme, selectedTemplate.id)}`
    + `${pageId ? `&page_id=${pageId}` : ''}`
    + `&language=${encodeURIComponent(language)}`
    + `${block === null ? '' : `&block=${block}`}`
    + '&settings=schema'
    + `&flash=${encodeURIComponent(message)}`);
}

async function save(request: Request, env: PluginEnv): Promise<Response> {
  const form = await request.formData();
  const theme = await themeFromId(env, formString(form.get('theme')) || null);
  if (!theme) {
    return acceptsJson(request)
      ? Response.json({ ok: false, message: 'Theme not found.' }, { status: 404 })
      : new Response('Theme not found.', { status: 404 });
  }
  const pageId = positiveInt(form.get('page_id'));
  if (!pageId) {
    return acceptsJson(request)
      ? Response.json({ ok: false, message: 'Invalid page id.' }, { status: 400 })
      : new Response('Invalid page id.', { status: 400 });
  }

  const viewer = viewerFor(request);
  const page = await cmsClient(env, viewer).get(pageId);
  const store = themeStore(env, theme);
  const templates = await themeTemplates(env, theme, store);
  const selectedTemplate = selectThemeTemplate(
    templates,
    formString(form.get('template')) || null,
    page.page_type ?? '',
  );
  if (!selectedTemplate) {
    return acceptsJson(request)
      ? Response.json({ ok: false, message: 'Theme template not found.' }, { status: 404 })
      : new Response('Theme template not found.', { status: 404 });
  }
  const lect = applyEditorFields(page.lect ?? {}, form);
  await updatePageLect(env, pageId, lect, viewer);

  const language = formString(form.get('language')) || 'mis';
  const block = positiveOrZeroInt(form.get('block'));
  if (acceptsJson(request)) {
    return Response.json({
      ok: true,
      message: 'Changes saved',
      themeId: theme.id,
      templateId: selectedTemplate.id,
      pageId,
      block,
      lect,
    });
  }

  const href = `${themeEditorHref(theme, selectedTemplate.id)}&page_id=${pageId}&language=${encodeURIComponent(language)}`
    + `${block === null ? '' : `&block=${block}`}`
    + `&flash=${encodeURIComponent('Changes saved')}`;
  return redirect(href);
}

function acceptsJson(request: Request): boolean {
  return request.headers.get('accept')?.includes('application/json') === true
    || request.headers.get('x-requested-with') === 'XMLHttpRequest';
}

export function editorError(env: PluginEnv, error: unknown): Promise<Response> {
  let message = 'The theme editor could not complete this request.';
  if (error instanceof CmsNotConfiguredError) message = error.message;
  if (error instanceof CmsApiError) {
    message = error.status === 403
      ? 'Approve the Theme Editor read/write page-type access in CMS plugin settings.'
      : `CMS responded ${error.status} (${error.code}).`;
  }
  return adminView(env.VIEWS, 'Theme Editor', 'error', {
    heading: 'Theme editor unavailable',
    message,
  });
}

function selectedPageFrom(url: URL, pages: CmsPage[]): CmsPage | null {
  const requested = positiveInt(url.searchParams.get('page_id'));
  return (requested ? pages.find((page) => page.id === requested) : null) ?? pages[0] ?? null;
}

/** The index back, only when the page actually carries that block. */
function blockIndexOnPage(page: CmsPage | null, index: number | null): number | null {
  if (!page || index === null) return null;
  const blocks = page.lect?._blocks;
  return Array.isArray(blocks) && isRecord(blocks[index]) ? index : null;
}

function selectedLanguage(url: URL, languages: string[], fallback: string): string {
  const requested = url.searchParams.get('language')?.trim().toLowerCase() || '';
  return languages.includes(requested) ? requested : fallback || languages[0] || 'mis';
}

function fieldGroups<T extends { group: string }>(fields: T[]): Array<{
  label: string;
  translationKey?: string;
  fields: T[];
}> {
  const translationKeys: Record<string, string> = {
    'Page values': 'plugins.theme-editor.editor.group_page_values',
    'Block settings': 'plugins.theme-editor.editor.group_block_settings',
    'Page pointers': 'plugins.theme-editor.editor.group_page_pointers',
  };
  return [...new Set(fields.map((field) => field.group))].map((label) => ({
    label,
    ...(translationKeys[label] ? { translationKey: translationKeys[label] } : {}),
    fields: fields.filter((field) => field.group === label),
  }));
}

function positiveInt(value: FormDataEntryValue | string | null): number | null {
  const parsed = Number.parseInt(typeof value === 'string' ? value : '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function positiveOrZeroInt(value: FormDataEntryValue | null): number | null {
  const parsed = Number.parseInt(typeof value === 'string' ? value : '', 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function formString(value: FormDataEntryValue | null): string {
  return typeof value === 'string' ? value.trim() : '';
}
