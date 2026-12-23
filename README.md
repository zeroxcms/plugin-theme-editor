# 0xCMS Theme Editor

Visual theme editing for 0xCMS. The first development slice can:

- authenticate as a normal 0xCMS Worker plugin;
- list available themes on the plugin dashboard and open a selected theme;
- discover the theme's JSON/Liquid templates during development sync and
  select which template renders the preview;
- list CMS pages from admin-approved page types;
- render the selected page with a host-file-backed Liquid theme, in the browser;
- select a page block from the preview or settings list without reloading the
  CMS page or preview (the approved browser asset composes the inspector from
  the initial page `lect`, with normal links as fallback);
- edit scalar attributes, localized values, pointers, nested items, and block
  values from `lect`, with the preview redrawing in the browser as you type;
- drive the block settings panel from the section's own `{% schema %}`, showing
  each setting's declared control and the Liquid a JSON template binds it with;
- show or hide a theme template's sections without reloading the page or the
  preview, stored per template so the change applies to every page that
  template renders;
- drag template sections into a new JSON `order`, and add another instance
  from the Liquid files available under the theme's `sections/` folder;
- write those template edits back into the theme's own files with
  `npm run theme:apply`, or publish them through the CMS's authenticated file API;
- clone a theme from GitHub and commit the templates back to it, without a
  `git` binary anywhere;
- save through the host `/__cms/pages/:id` API, preserving normal CMS
  versions, lifecycle hooks, and acting-user attribution.

## Development

```bash
npm install
CMS_ASSETS_DIR=/absolute/path/to/cms/src/core/views/assets npm run liquid:sync
npm test
npm run typecheck
npm run dev
```

The sync copies the host CMS's LiquidJS bundle into ignored `test/vendor/`. The
plugin does not depend on LiquidJS — it borrows the one every admin page already
loads — so the tests have to take the engine from the same place the browser
does. It is a one-off, needed again only when the host upgrades its bundle. See
[In-browser rendering](#in-browser-rendering).

`npm run dev` runs on port `8798` and reads and writes themes through the host
CMS's authenticated `/__cms/files` API, which owns `MEDIA_BUCKET`. The
legacy `THEMES` binding remains supported while existing themes are migrated.
The
local `dev` scripts explicitly use `CMS_URL` and `PLUGIN_SECRET` from
`.dev.vars` for admin authentication, so a stale or empty local `TENANTS` KV
namespace does not need to be prepared first. If you invoke Wrangler directly,
use `--var THEME_EDITOR_AUTH_MODE:env` as well. Deployed Workers leave this mode
unset and use the bound `TENANTS` registry for multi-tenant authentication.

To work against a checked-out theme instead, configure its source explicitly:

```bash
THEME_SOURCE_DIR=/absolute/path/to/views \
THEME_ID=example-theme \
THEME_LINK=1 \
npm run dev:theme
```

For example, the Colorholic theme is rooted at the directory that contains
`layout/`, `sections/`, `snippets/`, `templates/`, and `assets/`:

```bash
THEME_SOURCE_DIR=/Users/colin/Documents/code/projects/colorholicstyling/www-theme \
THEME_ID=www-theme \
THEME_LINK=1 \
npm run dev:theme
```

The dashboard's **Add theme** button opens the same setup as a form. Enter the
absolute checkout path and theme id to generate the local-development and R2
commands. The browser cannot read a path on your computer, so run the generated
command from this plugin checkout.

`dev:theme` stages the configured directory under ignored `views/theme/`, puts
it into `.dist/views/theme/`, passes `THEME_ID` to Wrangler as a local Worker
variable, and then watches the source into that live development fallback. By
default it copies files; with `THEME_LINK=1`, the local generated tree contains
symlinks to the source directories instead, while the generated manifest remains
local to the plugin checkout. A one-off `npm run theme:sync` uses the same required
`THEME_SOURCE_DIR`. The sync creates a `theme-manifest.json` containing the
available templates and copies only the theme contract trees; repository
metadata, package files, and other checkout material are ignored. It copies in
place and prunes what the source removed, because `wrangler dev` serves the
subtree live. Production deployment never runs this sync and does not require
the checked-out theme.

To preview more than one local checkout at the same time, register each one in
the ignored `local-themes.json` registry. The Add theme page generates this first
command for you:

```bash
THEME_SOURCE_DIR=/absolute/path/to/first-theme \
THEME_ID=first-theme \
THEME_LINK=1 \
npm run theme:add

THEME_SOURCE_DIR=/absolute/path/to/second-theme \
THEME_ID=second-theme \
THEME_LINK=1 \
npm run theme:add

npm run dev:theme
```

The watcher stages them under `.dist/views/themes/<theme-id>/` and emits a local
catalog, so the dashboard lists every registered checkout. Each id is independent
and can be selected in the editor; running `theme:add` again updates that id
without touching the others. Omit `THEME_LINK=1` to copy instead of symlinking.
The original `THEME_SOURCE_DIR=... npm run dev:theme` form remains supported for
a one-theme checkout.

For local single-tenant development:

1. Run the host CMS on `http://localhost:8787`.
2. Register this Worker URL as the `theme-editor` plugin.
3. Put the registration's dedicated secret in `.dev.vars` as
   `PLUGIN_SECRET=...`.
4. The manifest is `trusted-ui` + `autoTenant`; a deployed CMS Connect action
   enrolls the Worker through the tenant endpoints and stores the per-CMS
   record in `TENANTS` KV. `CMS_URL` + `PLUGIN_SECRET` remain the local
   single-tenant fallback.
5. Approve the requested page-type read/write scopes in the CMS plugin
   settings. The manifest requests `"*"`, but the Worker enumerates the
   concrete approved types returned by `/__cms/content-meta`; it never sends
   `"*"` as an actual page type.
   Also approve **See real names and contact details** for the page types whose
   contact details belong on the site, such as `site_settings`. The CMS hides
   emails, phone numbers and the names beside them until then, so previews and
   fields show `***`. Only the page being edited and its preview are shown in
   full, and only to users with `pii:reveal`; the page picker shows partly hidden
   names. Saving keeps values that were hidden.
6. Approve `/assets/theme-editor.js` and `/assets/theme-preview.js`. The first
   composes the inspector from the page `lect` already in the client view; the
   second draws the preview into the frame. Without the second the frame stays
   on "Loading preview…", since the Worker renders no theme HTML.
7. Open `/admin/plugins/theme-editor`, then choose a theme to edit.

## Architecture

```text
CMS admin
  └─ /admin/plugins/theme-editor
       └─ available themes
            └─ /editor?theme=example-theme
                 ├─ template manifest ─────────────▶ host `/__cms/files` → host `MEDIA_BUCKET` (`themes/`)
                 ├─ page list + content metadata ──▶ /__cms
                 ├─ preview iframe ────────────────▶ empty frame, written by the
                 │                                    editor page's renderer from
                 │                                    /preview/data + /preview/bundle
                 ├─ block focus ───────────────────▶ browser composition from page lect
                 ├─ section show/hide ─────────────▶ plugin state on the CMS
                 └─ AJAX settings save ────────────▶ PATCH /__cms/pages/:id
```

The built-in preview adapter projects standard 0xCMS `lect` block types into
the view models expected by theme sections. Theme identity, source paths,
templates, partials, and repository metadata all come from the selected theme;
none is compiled into the editor. The initial client view contains an
HTML-escaped JSON editor state; changing the focused block reads that local
state and does not call the plugin or CMS.

A JSON route template can declare page-backed data it needs outside the page
being previewed. The editor validates the names, sort fields, directions and
bounds, verifies that every page type is approved, then loads all collections
through one `/__cms/pages/list-batch` request:

```json
"resources": {
  "pages_by_type": {
    "service": {
      "limit": 60,
      "sort": "weight",
      "order": "asc",
      "group_by": {
        "tag_taxonomy": "categories",
        "include_untagged": true
      }
    },
    "team_member": { "limit": 60, "sort": "weight", "order": "asc" }
  }
}
```

Each result is a resource object. Liquid reads its flat list from `.pages` and,
when `group_by` is declared, its tag buckets from `.groups`:

```liquid
{% for page in pages_by_type['service'].pages %}...{% endfor %}
{% for group in pages_by_type['service'].groups %}
  {{ group.name }}
  {% for page in group.pages %}...{% endfor %}
{% endfor %}
```

The declaration limit is 20 resources and 500 selected pages in total.

The theme decides how a CMS block reaches the page, so selection overlays are
attached two ways:

- a `{ "type": "content" }` section renders blocks itself, so the overlay rides
  on each block's own `template` value, served from a `VirtualThemeStore` entry
  that wraps the real section;
- a section declared in a JSON template binds to a block by interpolating
  `page.blocks[N]` into its settings, so the overlay is inferred from that
  reference and guarded in case the page has no such block.

A declared section that reads no block, or mixes several, renders unwrapped
rather than claiming a selection it cannot represent.

The block overlay is visual across the whole block but accepts pointer events
only on its **Edit …** badge. Hovering anywhere on the block still reveals the
blue border and badge; clicking ordinary preview content reaches that content,
including any `data-theme-editor-field` inline editor.

### In-browser rendering

The Worker renders no theme HTML. `/preview` returns an empty frame, and
`/assets/theme-preview.js` loads the page as JSON from `/preview/data` and the
theme's template and Liquid partials from `/preview/bundle`, then draws the
page:

```text
/preview            → empty frame, no script of its own
  ├─ /preview/data   → { context, template, hidden, runtime }   (the CMS page)
  └─ /preview/bundle → { "/layout/default.liquid": "…", … }     (the theme)
```

**The renderer runs in the editor page, not in the frame.** The host strips
every `<script>` from a plugin HTML document and only lets an approved
`<script src>` survive inside a *client view*, where its `client-render.js`
restores it — so a renderer shipped inside the frame is deleted before the
browser ever sees it, and the frame would sit on "Loading preview…" forever.
The editor page is a client view, so its scripts do run; the frame is
same-origin, so the renderer writes the theme into it directly. The frame's
URLs travel as `data-` attributes on the `<iframe>`, since a JSON payload in a
`<script>` tag would be stripped for the same reason.

The first render writes the whole document, so the theme's own `<head>` is
installed; later renders replace the body alone, keeping the stylesheet from
being refetched and the scroll position from jumping.

Both requests are stamped with `&r=<timestamp>` and sent `cache: 'no-store'`,
and so are the theme's own assets — the frame's `<link>` to `site.css`, and the
`assetVersion` the renderer rewrites theme asset URLs with. Every hop already
answers `cache-control: no-store` (this Worker, the CMS proxy, the CMS's own
`/admin` middleware), but these URLs name a *theme* rather than a version of
one, and the bucket behind them changes on every push, publish, or clone. The
stamp is what makes that independent of a cache honouring the header — and
`assetVersion` in particular used to be this Worker's deploy id, which held one
stylesheet URL across every theme edit between deploys.

### Editing plain text in the preview

For JSON templates, the preview compiler automatically annotates an existing
semantic element when its entire text content is one directly bound setting.
This includes settings rendered in the section itself, settings passed through
the shared `section-head` snippet, and repeated template blocks such as feature,
service, step, team, and FAQ items:

```liquid
<h1>{{ section.settings.title | escape }}</h1>
```

The preview-only source becomes the equivalent of:

```liquid
<h1 data-theme-editor-field="{{ section.editor.fields.title | escape }}">
  {{ section.settings.title | escape }}
</h1>
```

The compiler exposes an editor field only when the setting is a direct
`{{ page.blocks[N].value }}` binding backed by an editable plain-text value;
indexed paths such as `page.blocks[N].features[0].name` are supported too.
Literals, computed Liquid, missing fields, rich HTML, mixed static/dynamic text,
and elements containing several settings keep their normal inspector controls.
Complex markup can still opt in explicitly with the
`data-theme-editor-field` form above; on the public site `section.editor` may be
absent, which produces an inert empty attribute.

In the editor, clicking an annotated element selects its block and makes the
existing element plaintext-editable. Keystrokes copy into the matching
`field:/...` inspector input without repainting the frame, so the caret remains
stable. Blur or Enter runs one normal Liquid render to apply escaping and
conditionals; Escape restores the value from before that inline edit. Saving
still uses the existing Values form and versioned CMS page API.

The frame is recognised by the placeholder its shell carries, never by
`readyState`. Every iframe holds a blank document until its navigation commits,
and that document already reports `complete` — so a warm cache, where this
script runs before the frame has committed, would otherwise draw the theme into
a document the real one is about to replace, leaving the placeholder showing.
Each render re-reads `contentDocument` for the same reason, and a frame that
reloads back to its placeholder is drawn again.

Both loads happen once, at start-up. Every render after that — typing in a
block, moving the selection, toggling a section — is local and reaches no
network at all.

That asset is not a second renderer. It imports `renderThemePreview` and
`applyEditorFields` from `src/`, and esbuild bundles them:

```bash
npm run build:preview
```

It does not bundle LiquidJS, and this plugin does not depend on it at all. The
host already loads one — `/assets/liquid.browser.min.js`, the UMD build that
defines `liquidjs` on the global — on every admin page for its own client-side
view rendering, and an approved plugin asset is injected after it. So
`src/theme/liquid.ts` reads that global instead of shipping a second copy: the
theme is parsed by the same engine the admin UI uses, and the approval-gated
asset stays small (18 KB rather than 97 KB).

That file is not the npm package. It is LiquidJS with the CMS's own `schema` tag
patched into the default tag registry, so testing against the package would test
an engine the browser never runs. `test/host-liquid.ts` installs the host's file
on the global the way the admin page does, and it is where the tests get their
engine too. Copy it in first:

```bash
CMS_ASSETS_DIR=../../../workers/cms/src/core/views/assets npm run liquid:sync
```

The copy lands in the ignored `test/vendor/`, so it cannot go stale in the repo,
and the sync prints the version it took. Tests fail with that command in the
message if it is missing.

`ThemeRuntime` is what lets the Worker's renderer run in the browser unchanged:
it carries plain values plus a `ThemeStore`, so the browser supplies an
in-memory store over the fetched bundle where the Worker would supply
`AssetThemeStore` over its asset binding. Nothing about the projection differs,
which is the point — a preview that reimplemented any of it would be free to
disagree with what the theme's own Worker renders.

The build output is ignored, and regenerated by `predev`, `pretest`, and
`predeploy`. `test/browser-preview.test.ts` runs the built bundle in a DOM
rather than the source module, since a browser build that failed to reach the
host's LiquidJS would still pass a source-level test; `test/editor-client.test.ts`
drives `theme-editor.js` against the real `editor.liquid` markup, so the data
hooks it depends on cannot drift from the template that emits them.

Both `/assets/theme-editor.js` and `/assets/theme-preview.js` are approval-gated:
the host pins each file's SHA-384 when an admin approves it and recomputes it on
every serve, so **changing either one requires re-approving it** in the CMS
plugin settings before it will load again.

### Section schemas

The block settings panel has two modes. **Values** lists what `lect` actually
stores, inferred from each value's shape. **Schema** reads the section's own
`{% schema %}` tag out of `sections/<type>.liquid`, the way Shopify does, so
labels, control types, option lists, and ordering come from the theme author —
a `select` renders as a dropdown of its declared options rather than a text box.

**Schema mode edits the template, not the page.** Each control holds the Liquid
the template binds that setting to, and underneath sits what that Liquid
*resolves to* — not the stored value it happens to read, so editing a binding
to `hello` shows `hello`, and pointing it at another block value shows that
value. Resolution runs through `resolveThemeBinding`, which shares the preview's
render data, so what the hint reports is what the section would receive:

```text
Eyebrow      text       [ {{ page.blocks[0].eyebrow }} ]
                          16-Colour analysis          ← the binding, resolved
```

The editor page asks the preview for that answer as the binding is typed, so no
request is made. The Worker's first paint of a hint is the stored value it
matched, which agrees whenever the binding is still the theme's own; the editor
replaces every hint once the renderer is up.

Saving posts to `/template-settings`, which writes those bindings into the
override layer alongside the hidden set — the theme's own template file is
a read-only asset that `theme:sync` regenerates, so the edit is layered over it.
The compiler merges the override into the section's declared settings before
resolving them, and the same set is handed to the browser renderer, so the frame
redraws through the new binding.

Only bindings that *differ* from the theme's own template are stored. Recording
one the theme already declares would freeze it, so a later edit to the theme
file would be masked by an override repeating what it used to say — the same
reason the hidden set stores keys rather than a copy of `order`. Settings a
section's schema does not declare are refused, and a binding cleared to nothing
means the template no longer sets it.

Page *values* are still edited in the Values panel; the two panels save to
different routes and the form's action follows the mode.

The resolved value shown under each binding comes from matching schema ids to
`lect`: ids name the *view model* a section renders, so candidate paths are
matched against the fields the editor derived — `bodyHtml` reads `body`,
`pictureAlt` reads `picture_alt`, `primary_label` reads `primary.label`. Some
settings are computed by the projection rather than stored (`hasNews`,
`indexLabel`, `whatsappHref`) and say so instead of showing a value. Against the
development theme 72 of 75 declared settings resolve.

Both panels are built whichever mode the URL asks for, so switching between
them is a client-side toggle with no page load; the inactive one is a disabled
`<fieldset>`, which keeps its inputs out of the save payload where they would
otherwise compete with the visible panel's for the same `lect` paths. Mode stays
a URL parameter (`&settings=schema`) — kept in step with `replaceState` — so it
survives reloads, rides along when the page/template/language selectors reload
the editor, and is shareable.

Selecting a *different* block in schema mode still loads from the server, since
only the Worker reads the theme's schema. The mode links carry the block their
panel was built for and fall back to normal navigation when it no longer matches
the selection, rather than showing a panel that describes another block.

### The host media bucket

The host CMS `MEDIA_BUCKET` is also the theme library, but the plugin does not
bind that bucket. When the manifest declares `"filePrefixes": ["themes/"]`, a
CMS administrator must approve that prefix in **Plugins → Files** before the
plugin can use it. The plugin then uses the authenticated host API at
`/__cms/files`; the CMS writes the request into its own `MEDIA_BUCKET`. New themes are stored under a dedicated
`themes/` prefix and **per tenant**, under
`themes/t/<tenant-ref>/<theme-id>/`, so
`themes/t/9f86d081884c7d65/example-theme/templates/page.json` is that CMS's
`example-theme` page template. The registry is the bucket listing rather than
anything compiled into this Worker, so adding a theme is uploading a folder.
Each theme names itself in its own `theme-manifest.json`.

During migration, the plugin reads the media bucket first and keeps legacy-only
themes from `THEMES` visible and editable. If the same theme id exists in both,
the media copy wins; GitHub clones, uploads, and new edits use the authenticated
host API. `THEMES` is only the compatibility path for an older standalone
deployment. After the old objects have been copied or retired, remove the
legacy binding.

```text
worker-cms-media/
  themes/t/9f86d081884c7d65/     ← one connected CMS
    example-theme/        ← one of its themes
      layout/ sections/ snippets/ templates/ assets/
      theme-manifest.json
    studio-minimal/       ← another
  themes/t/3b7c9a12ef4d5061/     ← a different CMS, its own themes
```

The prefix is part of the isolation boundary, not a naming convenience. Legacy
`THEMES` deployments can serve several tenant scopes from one bucket, and R2
has no per-prefix access control, so without it two tenants that clone
repositories of the same name write to the same folder and overwrite each
other. Host-backed stores preserve the same key layout while the authenticated
CMS connection selects which host-owned bucket is reached. The prefix is
derived from the authenticated tenant context — never from an upload caller —
and `t` is reserved and cannot be a theme id.

A single CMS configured the pre-multi-tenant way (`CMS_URL` + `PLUGIN_SECRET`
rather than the `TENANTS` registry) keeps its unprefixed keys, so existing
installs need no migration. To move themes into a tenant prefix after
connecting through the registry:

```bash
npm run theme:migrate-prefix -- --tenant=https://cms.example.com --themes=example-theme --dry-run
```

Drop `--dry-run` to copy, add `--remote` for the deployed bucket. Nothing is
deleted: confirm the themes still load, then remove the originals yourself.

A host-backed or legacy bucket store is what makes the theme *writable*. An
asset binding is immutable at runtime, which is why the editor keeps overrides
at all; `themeStore()` hands back a `CmsThemeStore` for a host-media theme and
an `R2ThemeStore` only for a legacy standalone theme. `isWritable()` is what
the publish route checks. Everything else — the renderer, the schema reader,
the bundle endpoint, the browser bundle — is unchanged, because they only ever
knew `ThemeStore`.

Fill the bucket from a checked-out theme (both variables are explicit so the
editor has no dependency on a particular local repository):

```bash
THEME_SOURCE_DIR=/absolute/path/to/views \
THEME_ID=studio-minimal \
npm run theme:push
```

The upload goes through the plugin rather than a direct R2 binding. In a
connected install it calls the authenticated host API, so the host writes the
files into its own media bucket. It sends text sources as UTF-8 and
images/fonts as base64 bytes, and the Worker regenerates `theme-manifest.json`
from the files accepted. With no host API or legacy bucket configured, the
local registry (or the legacy theme staged under `.dist/views/theme/`) supplies
the available themes, but it is immutable at runtime.

R2 supports multiple themes automatically: run `theme:push` once per checkout
with a different `THEME_ID`, or clone/upload more folders through the dashboard.
The Worker lists the tenant-scoped theme ids and shows them alongside any local
registry entries; duplicate ids use the bucket copy.

The plugin does not bind the host's `MEDIA_BUCKET`. The host owns that binding
and exposes the generic authenticated file API to plugins that opt in with
`"filePrefixes": ["themes/"]`; the CMS administrator must approve the
declared prefix before the API accepts reads or writes.

An older standalone deployment may keep this compatibility binding:

```toml
[[r2_buckets]]
binding = "THEMES"
bucket_name = "cms-themes"
```

For a connected tenant, the effective media-bucket object prefix is
`themes/t/<tenant-ref>/<theme-id>/`; the tenant prefix is derived from the
authenticated CMS request and cannot be supplied by an upload caller. A theme
can therefore be added by `theme:push` or the dashboard's GitHub clone flow.
The root must contain (or the importer will generate) `theme-manifest.json`.

The host API currently supports authenticated `GET`/list, `HEAD`, and `PUT`
operations under the manifest-declared and host-approved `themes/` prefix.
Without approval it returns `403 file_storage_not_approved`. Host-backed theme deletion is
intentionally not exposed yet; the dashboard hides delete for those themes.
Legacy standalone themes retain the existing direct-bucket delete flow.

Older standalone themes use `t/<tenant-ref>/<theme-id>/` in `THEMES` (or an
unprefixed theme folder for the legacy single-tenant install). They remain
available while both bindings are present, so the migration can be performed
incrementally.

When the plugin is enrolled as a multi-tenant connection, pass the CMS origin
and the dedicated registration secret used by that connection:

```bash
CMS_TENANT=http://localhost:8787 \
PLUGIN_SECRET=<theme-editor-registration-secret> \
THEME_SOURCE_DIR=/absolute/path/to/views \
THEME_ID=studio-minimal \
npm run theme:push
```

Publishing folds the override layer into the theme's own files:

```text
POST /admin/plugins/theme-editor/publish   → writes each template, clears what applied
```

It is the deployed twin of `theme:apply` and shares its merge, so both produce
the same file. A theme served from the asset bundle refuses with a 409 pointing
at `theme:apply`, since only the machine holding the theme can write it there.

### GitHub

A theme can be cloned from a repository and committed back to it, from the
dashboard. There is no `git` here — a Worker has no filesystem and no
subprocesses — so both directions use GitHub's Git Data API over `fetch`:

```text
clone   read ref → commit → tree (recursive) → blobs   → write through the host file API
push    blobs → tree (on the branch's current one) → commit → move the ref
```

Building the push tree on `base_tree` is what keeps it safe: files this editor
never touched are carried over rather than dropped by omission, and the whole
push lands as one commit rather than a file at a time.

Cloning writes the repo into the bucket as a theme folder and records the repo
in that theme's `theme-manifest.json`, so pushing later needs no second setup —
the dashboard shows those themes as `owner/repo@branch` and gives them a
**Push to GitHub** button. Only files the renderer reads are cloned
(`.liquid`, `.json`, `.css`, images, fonts), and only from the directory you
name, so a repository holding a site alongside its theme brings across just the
theme.

#### GitHub App connection (recommended)

The dashboard supports a Shopify-style **Connect GitHub** flow. GitHub handles
sign-in and lets the installer grant either all repositories or only selected
repositories. The temporary GitHub user token is never stored; clone and push
mint a new one-hour installation token as needed.

The installation id and account label are stored **on the CMS that connected
them**, as plugin state under the key `github.connection` (see
`/__cms/state` in the host). That is deliberate: one plugin Worker serves many
CMS hosts, so a record kept here would outlive the host it describes, stay
invisible to that host's admins, and be readable by whoever operates the
plugin. The App credentials are resolved from the authenticated tenant's
`TENANTS` KV `vars`, so each CMS can use an independently configured GitHub App.
The host keeps plugin state in D1, which is plaintext at rest.

Installs made before this moved host-side are read once from the legacy
`GITHUB_CONNECTIONS` KV namespace and written through to the host, so that
namespace drains as tenants use the editor and can then be unbound.

Create a GitHub App under the account or organisation that will own the
integration:

1. Set the callback URL to the **plugin Worker's public origin** plus
   `/__plugin/github/callback`, for example
   `https://worker-cms-plugin-theme-editor.example.workers.dev/__plugin/github/callback`.
   Use the plugin domain, not the CMS admin domain: GitHub redirects directly
   to the plugin Worker, which then completes the connection for the CMS.
2. Enable **Request user authorization (OAuth) during installation**. The
   callback uses that short-lived user authorization to verify that the person
   returning from GitHub can really access the installation id; GitHub warns
   against trusting the query parameter by itself.
3. Under repository permissions set **Contents: Read and write**. No
   organisation permissions or webhook events are required.
4. Choose **Any account** when several customer organisations will install the
   App. A private App is enough when it will only ever be installed on its
   owner's account.
5. Generate a private key and record the App id, slug, client id, and client
   secret. Leave **Redirect on update** off; **Manage repositories** opens
   GitHub in a new tab and the dashboard sees the new selection when reloaded.

The GitHub installation connection itself is held by the CMS, but the plugin
still uses its `TENANTS` KV registry for multi-tenant authentication. For an
independently configured App, put all six App values in that tenant's record:

```json
{
  "secret": "pairwise-host-plugin-secret",
  "vars": {
    "GITHUB_APP_ID": "123456",
    "GITHUB_APP_SLUG": "tenant-theme-editor",
    "GITHUB_APP_PRIVATE_KEY": "-----BEGIN RSA PRIVATE KEY-----\\n...\\n-----END RSA PRIVATE KEY-----",
    "GITHUB_APP_CLIENT_ID": "Iv1.example",
    "GITHUB_APP_CLIENT_SECRET": "tenant-client-secret",
    "GITHUB_APP_STATE_SECRET": "at-least-32-random-characters-for-this-tenant"
  }
}
```

The plugin manifest declares these names as `tenantVars`. During CMS Connect,
the latest host and SDK can seed a new tenant record from matching Worker
environment values; existing tenant-specific values win. After the CMS shows
the plugin as connected, edit the per-tenant values directly in **Admin →
Plugins → Theme Editor → Tenant variables**. Blank values remove a variable.

Worker-level values are optional defaults for this per-tenant setup. If every
tenant has its own record, they do not need to be present on the Worker.

For a single deployment-wide App instead, keep the credentials as Worker
secrets:

```bash
npx wrangler secret put GITHUB_APP_PRIVATE_KEY
npx wrangler secret put GITHUB_APP_CLIENT_SECRET
npx wrangler secret put GITHUB_APP_STATE_SECRET
```

Paste the complete downloaded PEM, including its `BEGIN`/`END` lines, for
`GITHUB_APP_PRIVATE_KEY`. The Worker accepts GitHub's PKCS#1 download format as
well as PKCS#8. Use an independently generated random value of at least 32
characters for `GITHUB_APP_STATE_SECRET`.

Because tenant KV values are operator-readable, storing private keys and client
secrets there is an intentional trade-off of independent App configuration.

The connect request originates inside an authenticated CMS admin request and
places the CMS tenant id, acting user id, expiry, and random nonce in an
HMAC-signed ten-minute `state`. The public callback resolves that tenant's
configuration before verifying the state, then exchanges the one-time code
with that tenant's client id and secret, asks GitHub which installations the
user can access, checks **Contents: write**, and only then stores:

```json
{
  "installationId": 12345678,
  "accountLogin": "example-org",
  "accountType": "Organization",
  "repositorySelection": "selected",
  "manageUrl": "https://github.com/organizations/example-org/settings/installations/12345678",
  "connectedAt": "2026-07-31T00:00:00.000Z"
}
```

The key uses the CMS tenant's opaque ref, so two CMS hosts connected to one
plugin Worker cannot read, replace, or disconnect one another's installation.
Disconnecting in the dashboard removes only this CMS pairing; it does not
uninstall the App on GitHub.

#### Personal-token fallback

The manual fallback uses a fine-grained personal token with **Contents: read and
write**. Put it in the connected tenant's `TENANTS` KV record, under `vars`:

```json
{
  "secret": "pairwise-plugin-secret",
  "vars": {
    "GITHUB_TOKEN": "github_pat_…"
  }
}
```

The plugin still accepts a Worker-level `GITHUB_TOKEN` as a compatibility
fallback for a single-tenant deployment, but a tenant `vars.GITHUB_TOKEN`
overrides it after tenant authentication.

If a tenant has a connected GitHub App, the installation always wins; the
plugin does not silently fall back to a broader deployment token when that
installation expires, is suspended, or loses repository access.

KV values can be read back by operators, unlike Worker secrets, which is why the
GitHub App installation is the preferred path when it is available.

Without an App installation or fallback token the dashboard says so and refuses
before making any GitHub request; the same is true with no host file API or
legacy bucket to clone into. Connect, disconnect, clone, and push are gated on
`theme-editor:write`.

### Writing edits back into the theme

A Worker has no filesystem, so the plugin can never edit the theme it renders —
the overrides above are a layer over files it can only read. `theme:apply` runs
on the machine that *does* have the theme checked out, and is what makes them
permanent:

```bash
npm run theme:apply -- --dry-run   # show what would change
npm run theme:apply                # write the theme, then clear what applied
```

It reads `/overrides` from the running plugin, merges each template's overrides
into the theme's own JSON — additions extend `sections`, rearrangements replace
`order`, hidden keys leave it, and changed bindings replace what the section
declares — writes the file, and only then clears what it
applied, so a failed write leaves the edit in the editor rather than losing it
between the two. A hidden section keeps its definition and loses only its place
in `order`, so showing it again is putting the key back rather than rebuilding
it. `theme:watch` then picks the file up and the preview re-renders from the
theme itself.

It needs `npm run dev` running (it reads `PLUGIN_SECRET` from `.dev.vars`) and
requires `THEME_SOURCE_DIR`; `PLUGIN_URL` and `THEME_ID` choose the target.

#### Publish — the deployed equivalent

A host-backed or legacy bucket theme needs no checkout: **Publish** in the
editor does the same merge in the Worker. For a theme cloned from GitHub it
also commits, so one button means "write this into the theme and push it".

The order is load-bearing: compute every new file, **commit**, write through the
selected theme store, then clear the override layer. Writing the theme first
would be unrecoverable —
replayed against an already-applied template the override yields no changes, so
a publish that failed to push could never be retried and the edits would be
stranded as applied locally but never committed. A failure anywhere leaves the
edits in the editor.

Only templates that actually changed are committed; the rest of the branch
carries over through `base_tree`. The commit message lists the changes
themselves (`hero.title: (unset) → page.title`), and a commit whose tree matches
the branch head is skipped rather than added as an empty commit — which is what
makes a retry after a partial failure safe. Commits go straight to the branch
recorded in `theme-manifest.json`.

A theme with no repository publishes to its selected store and reports
`pushed: false`; that is not a failure, since the host/legacy theme storage is
what serves the site. A theme that *has* one must reach it, so a GitHub failure
fails the whole publish rather than silently leaving the repository behind.

**Push to GitHub** on the dashboard commits what the selected theme store
already holds, so it refuses while any editor changes are still unpublished — pushing then would put
a copy of the theme *without* them into the repository and look like it worked.

### Presence and field highlighting

The editor shows who else has this page open, and outlines the field they are
in. Both come from the CMS's **own** editing session for the page — the same
`/admin/api/presence/:pageId` and `/admin/api/sync/:pageId` the native editor
uses — so someone editing in the native editor and someone editing here see
each other rather than each keeping a private idea of who is present. The
plugin never proxies those endpoints; the browser calls them directly on the
CMS origin.

Field highlighting is sent as well as received, but **only** `focus`/`blur`,
which the host relays and never stores. An `op` would join the shared overlay
of uncommitted edits, and that overlay is committed by the CMS's own save
route — which this editor does not use, it writes through the plugin API — so
an op sent from here would leave every other editor showing a pending change
that nothing ever clears.

Two limits worth knowing:

- The host identifies a field by its input's `name`, and the two editors name
  the same data differently (`field:/_blocks/0/title/en` here, blueprint syntax
  natively). So *presence* is shared across both editors, while a field
  outline only appears between people using the same one.
- The host forwards no avatar to plugins, so a theme editor shows as initials.

All of it is an enhancement: the editing session needs the CMS's `content:write`
permission, and a user without it gets an editor that behaves exactly as it did
before.

### Template sections

Hiding a section drops its key from the `order` the preview compiles, leaving
the theme's own template file untouched. That decision belongs to the template
rather than to one page's content, so it cannot live in a page's `lect`; and
`.dist/views/theme/` is a read-only asset subtree that `theme:sync` regenerates, so
it cannot be written back to the theme either. It is stored on the CMS instead,
as plugin state, one key per theme:

```text
theme.overrides.<theme-id> → {"page":{"hidden":["hero"],"settings":{}}}
```

The host owns it for the same reason it owns the GitHub connection: these are
one CMS's content decisions, and a record kept in this Worker's KV would
outlive the host and stay invisible to its admins. It also needs D1's strong
consistency — this is a read-modify-write, and under KV's eventual consistency
a toggle could visibly bounce back for a few seconds.

One key per theme rather than per template keeps reading them all a point read
instead of a scan, keeps that read-modify-write to a single row, and bounds the
key count by the number of themes.

Hidden *keys* are stored rather than a copy of the order array. An order is
stored only after someone deliberately rearranges or adds sections, and keys a
theme author adds later are appended when that order is applied rather than
being lost to the older snapshot.
Reads degrade to "nothing hidden" when the CMS cannot be reached — an
unreachable store must never blank out a preview, and this layer only affects
the editor's own preview, since the public site renders from the published
theme files — while writes report that the change did not land.

Nothing is cached: overrides are read straight after they are written, so a
toggle handled by one isolate has to be visible to the next request whichever
isolate takes it.

Installs predating this keep their edits: entries still in the legacy
`THEME_OVERRIDES` namespace are adopted the first time a theme is opened,
collapsed into the per-theme record, and deleted from KV — so the namespace
drains on its own and can then be unbound.

The toggle posts to `/admin/plugins/theme-editor/visibility`; drag/drop posts
the complete validated sequence to `/admin/plugins/theme-editor/section-order`;
and the Add tool posts a section type discovered from `sections/*.liquid` to
`/admin/plugins/theme-editor/section-add`. Each section row also has a
confirmed Delete action that posts to
`/admin/plugins/theme-editor/section-delete`. A deleted section disappears
from the pending preview immediately; publishing removes both its definition
from `sections` and its key from `order`. All need
`theme-editor:write`. When the frame can be redrawn in the page, the editor
sends that post itself, updates the row, and hands the returned hidden set to
the renderer — no page navigation and no frame reload. `setSectionHidden`
returns exactly what it stored, so the redraw cannot disagree with the
override. Everything is a plain `<form>` underneath, so the same toggle still
works through a normal post and reload when the browser assets are unapproved,
and a failed request falls back to submitting for real rather than failing
quietly. Sections bound to a block carry their
toggle on that block's row; sections bound to none — a page header, or a
`{ "type": "content" }` block loop — are listed under "Template sections" so
every declared section stays reachable.

## Next phases

1. Extend schema reading to a section's `blocks[]` entries, so repeated items
   (features, services, steps) get declared labels and controls too; the
   section-level `settings[]` already come from the theme.
2. Add block and item add/delete/reorder operations with the CMS structured
   editing contract.
3. Add draft preview support for related pages, media proxy behavior, template
   diagnostics, and responsive viewport controls.
4. Version the bucket's theme folders (`example-theme/v3/…`) for rollback,
   and cache the bundle per theme version so a render is not one R2 read per
   partial. The registry and the writable store are in place.
5. Add drag selection and richer unsaved-change state while preserving the
   current server-rendered fallbacks.
