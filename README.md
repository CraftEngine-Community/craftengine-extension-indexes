# CraftEngine extension index

**English** · [简体中文](README.zh-CN.md)

This index lists community projects such as plugins, resource packs and CraftEngine Packs (CE Packs). Approved projects appear on the CraftEngine Wiki’s **Community Extensions** page.

## Get listed

If your project has an [open submission](https://github.com/CraftEngine-Community/craftengine-extension-indexes/issues?q=is%3Aissue+is%3Aopen+-label%3Arejected), add any details to that issue.

**GitHub repositories · Automatic discovery**

1. Open your public repository and click the gear next to **About**.
2. Under **Topics**, add `craftengine-extension` and any relevant [type tags](#type-tags). For a plugin that includes a resource pack, add both `plugin` and `resourcepack`.
3. Save your changes. The daily scan opens a review issue for each new project. No form is needed.

Once listed, update the repository description, Topics or `craftengine-extension.json` directly. The bot checks for changes daily.

**Third-party websites · Manual submission**

1. Open the [external project form](https://github.com/CraftEngine-Community/craftengine-extension-indexes/issues/new?template=add-extension.yml). Enter the HTTPS project page URL under **Source** and the project name under **Name**.
2. Add any relevant **Types**, such as `resourcepack, craftengine-pack` for a CE Pack that includes a resource pack, and submit the issue.

When the website changes, open the project on the Wiki and choose **Edit** to update the listing.

<details>
<summary>External project form fields and examples</summary>

All fields are public. Keep secrets and private links out of the form.

| Field | What to enter | Example |
| --- | --- | --- |
| `Source` (required) | HTTPS project page on a third-party website without credentials. Limit of 2,048 characters | `https://example.org/lanterns` |
| `Name` (required) | Project display name | Paper Lanterns |
| `Types` | [Registered type IDs](types.json). Omit `craftengine-extension` | `resourcepack, craftengine-pack` |
| `Author` | Author or team | Starlight Studio |
| `Description` | What the project does, in one line | Adds eight lanterns that light up at dusk. |
| `Discord` | Official invite link | `https://discord.gg/example` |
| `QQ` | Group number or official invite link | `123456789` |
| `Translations` | Paste JSON for the fields you want to translate | `{"name":{"zh-Hans":"纸灯笼"}}` |

Check the bot’s reply. Edit the original issue to correct required fields. The bot explains any shortened text or skipped optional fields.

</details>

## Type tags

Add **Topics** one at a time. In **Types**, use commas as in `plugin, resourcepack`, or leave it blank for **Uncategorized**.

| Plugin | Resource Pack | CE Pack | Tool | Paid |
| --- | --- | --- | --- | --- |
| `plugin` | `resourcepack` | `craftengine-pack` | `tool` | `paid` |

## Project details and updates

<details>
<summary>Set the project name, icon and background</summary>

### Customize your listing

Create `craftengine-extension.json` in the root of your repository’s default branch. Save it as UTF-8, up to 16 KiB.

Every key is optional. Keep the ones you need and replace the sample values. Set types in **Topics**.

```json
{
  "name": { "en": "Paper Lanterns", "zh-Hans": "纸灯笼" },
  "author": { "en": "Starlight Studio", "zh-Hans": "星光工坊" },
  "description": {
    "en": "Adds eight lanterns that light up at dusk.",
    "zh-Hans": "添加 8 款黄昏时自动亮起的纸灯笼"
  },
  "accent": "#E78C32",
  "icon": "assets/lantern.png",
  "background": "assets/lanterns.webp",
  "discord": "https://discord.gg/example",
  "qq": "123456789"
}
```

Commit the images and `craftengine-extension.json` to the **default branch of the same repository**.

For `icon` and `background`, use paths relative to the repository root. **URLs are not supported**, including GitHub file and raw URLs for files in the same repository.

| Key | Purpose and format |
| --- | --- |
| `name`, `author`, `description` | Project name, byline and summary. Use a language object or a single string for English |
| `accent` | Accent color as six hexadecimal digits, `#RRGGBB` |
| `icon` | Square image, 128–1024 px per side, up to 5 MiB. Aim for 256 × 256 px |
| `background` | 700–2800 px wide, 200–800 px high, aspect ratio 3:1 to 4:1, up to 10 MiB. Aim for 2100 × 600 px |
| `discord`, `qq` | Shown in project details only. See “Languages, text limits and invite links” below |

- Use `assets/lantern.png`. Paths such as `/assets/lantern.png` and `./assets/lantern.png` are invalid.
- Separate directories with `/`. Names may contain ASCII letters, digits, dots, hyphens and underscores. Avoid standalone `.` or `..` segments.
- Use PNG, JPEG or WebP files with matching extensions. Keep the subject near the center. The list usually crops the top and bottom of a banner, while the grid crops the sides.
- The index encodes new and replacement artwork directly from the original file to AVIF. Icons are resized to at most 192 px and backgrounds to at most 1344 px wide. Transparency is preserved losslessly at the output size.
- Published icons can be up to 1 MiB and backgrounds up to 2 MiB. If an image exceeds the limit after conversion, check the issue for the encoded size and suggested dimensions. The index hosts approved images.

</details>

<details>
<summary>Languages, text limits and invite links</summary>

**Translations** support English (`en`), Simplified Chinese (`zh-Hans`) or both. In the form’s **Translations** field, include any of these three keys.

```json
{
  "name": { "zh-Hans": "纸灯笼" },
  "author": { "zh-Hans": "星光工坊" },
  "description": { "en": "Adds eight lanterns that light up at dusk." }
}
```

For each language, the Wiki prefers the form’s translation, then the repository’s. Missing translations fall back to English, then the original text.

**Text** must fit on a single line. Width is measured separately per language. English letters count as 1 unit. Chinese characters, fullwidth symbols and wide emoji usually count as 2.

| Width | Name | Author | Description |
| --- | ---: | ---: | ---: |
| Suggested for cards | 22 | 18 | 72 |
| Maximum | 120 | 100 | 500 |

The final `…` counts toward the limit when the bot shortens text.

**Community links** from the form take precedence. Use official HTTPS invites and avoid third-party shorteners.

- Discord accepts `https://discord.gg/<code>` or `https://discord.com/invite/<code>`. Use 1–64 letters, digits, hyphens or underscores for the code. Omit query parameters.
- QQ accepts a 5–12 digit group number starting with a nonzero digit, or one of these official links. Keep the original query parameters.

```text
https://qm.qq.com/q/<code>
https://qm.qq.com/cgi-bin/qm/qr
https://jq.qq.com/
https://qun.qq.com/universal-share/share
```

</details>

<details>
<summary>Edits, automatic updates and deletions</summary>

**Update a GitHub repository**

The daily scan checks all listed GitHub repositories, including those added by maintainers.

- Edit the description and **Topics** under **About**. Update the display name, translations, images or invites in `craftengine-extension.json` at the root of the default branch.
- Type changes and field removals sync automatically when they preserve manual edits. Removing all type tags leaves the listing **Uncategorized**.
- Renames, transfers, new or replaced content and conflicts with manual edits trigger review. Affected fields keep their approved values until then.

**Request an edit or removal on the Wiki**

Anyone can open a GitHub or external project on the Wiki and choose **Edit** or **Delete** to open a prefilled form.

- When [editing](https://github.com/CraftEngine-Community/craftengine-extension-indexes/issues/new?template=edit-extension.yml), keep the original `Platform` and the listed GitHub URL. For an external site, you can update `Source` to the new HTTPS page.
- Include all translations and links you want to keep. Clearing `Types` removes all types. Clearing manual translations or invites may reveal repository values.
- To [delete a listing](https://github.com/CraftEngine-Community/craftengine-extension-indexes/issues/new?template=remove-extension.yml), copy the exact current URL into `Source` and explain why in `Reason` using 1–1,000 plain-text characters. The project itself stays intact.
- If opening either form directly, look up the name and byline under `projects` in the [project directory](https://raw.githubusercontent.com/CraftEngine-Community/craftengine-extension-indexes/data/index.json). Copy the matching `issue@revision` key, such as `51@2`, into `Entry`.

</details>

## Index maintenance

<details>
<summary>Submit through Actions, review requests and resolve conflicts</summary>

Collaborators with **Write, Maintain or Admin** access can approve additions and edits.

1. Check the source and validation notices. For new images, download the `extension-media` artifact from the workflow run linked in the issue.
2. Comment `/prepare`. Copy the entire draft command into a **new comment on the same issue**.
3. Keep the draft ID on the first line. Edit the full JSON and post the comment to publish. Request a fresh draft if it expires.

```text
/merge <draft-id>
{
  "source": "github",
  "url": "https://github.com/example/paper-lanterns",
  "name": "Paper Lanterns",
  "author": "Starlight Studio",
  "description": "Adds eight lanterns that light up at dusk.",
  "types": ["resourcepack", "craftengine-pack"]
}
```

Keep all six keys. Leave `source` and `url` unchanged. Set `types` to an array of IDs or `[]` to clear it.

Omitting `translations`, `discord`, `qq` or `display` removes that field. In `display`, keep the proposed or approved image identifiers, or omit them.

**Resolve conflicts** by comparing the previous repository value, the approved listing and the new value. Drafts keep approved values for conflicts. To switch to the new value, remove only its matching manual override.

**To decline a request**, comment `/reject` or add `rejected` to close it and skip that version. To reconsider, remove the label and reopen the issue.

**Maintainer submissions** use GitHub Actions. Choose **Run workflow** on `main` and review the resulting issue.

- [Submit a GitHub repository](https://github.com/CraftEngine-Community/craftengine-extension-indexes/actions/workflows/add-github.yml) is the only way to add a repository manually. Set `source` to `owner/repo` or the full GitHub URL. The defaults for `name` and `author` are the repository name and owner.
- [Submit an external project page](https://github.com/CraftEngine-Community/craftengine-extension-indexes/actions/workflows/add-external.yml) requires the HTTPS project URL in `source` and the project name in `name`.

Other inputs use lowercase form field names. For manual GitHub submissions, the index publishes the reviewed inputs and records the current repository values for future comparisons.

</details>

<details>
<summary>Setup, removal and recovery, blocklist and type management</summary>

1. Set `main` as the default branch. Enable Issues and Actions. Allow `GITHUB_TOKEN` to use the declared `contents` and `issues` permissions.
2. The first push runs [Sync index configuration](https://github.com/CraftEngine-Community/craftengine-extension-indexes/actions/workflows/index.yml) to create labels and the `data` branch. You can also run it manually. Restrict direct pushes while allowing workflow writes.
3. [Discovery](https://github.com/CraftEngine-Community/craftengine-extension-indexes/actions/workflows/discover.yml) runs daily at 20:17 UTC or on demand. To preview candidates locally on Node.js 22+, run `npm ci` followed by `npm run preview`.

**Batch scans** — The workflow processes up to 50 projects at a time and reuses search results by repository ID within the same run. For searches exceeding 1,000 matches it splits the query by creation time and verifies the total. The scanner reads public display files through GitHub Raw first and verifies missing files for existing displays via the Contents API. Each new project gets its own review Issue.

**Rate limits and retries** — When GitHub limits requests or a scan reaches its ten-minute budget, the workflow saves pending batches and the retry time in the Actions cache. It honors GitHub’s wait time. If none is given for a rate limit, the delay starts at one minute and doubles up to 60 minutes. Even manual runs skip the scan during this cooldown.

At minutes 02 and 32 of each hour, the workflow only resumes work due for retry. Daily and manual runs also resume pending work first. If the cache is evicted, the next daily or manual scan rebuilds the full queue.

| Task | What to do |
| --- | --- |
| Remove or restore | Only admins can review removals. Comment `/remove` on a removal issue. To restore a listing, approve a new manual submission with `/prepare` and `/merge` as an admin |
| Unavailable repository | A 404 or 410 for the repository ID opens a removal issue. Approval rechecks the ID. Recovery or a network error keeps the listing live |
| [Block an owner](blocklist.json) | Use `{"owners":["example"],"ownerIds":[12345678]}`. User and organization logins are case-insensitive. Account IDs are numbers. Either match skips the repository and keeps existing listings unchanged |
| [Register a type](types.json) | Follow the format of the existing entry `"plugin": {"en":"Plugin","zh-Hans":"插件"}`. Both labels require 1–80 characters each. IDs allow 1–50 lowercase letters, digits and hyphens, starting with a letter or digit. Reserve `craftengine-extension` for discovery |
| Issue labels | `automated` and `manual` identify the origin. `duplicate` points to the original thread. `superseded` marks an outdated review |

</details>

<details>
<summary>Review records, Wiki publishing and v2 migration</summary>

**Review records** — On the `data` branch, `index.json` is a compact directory. Its `projects` object maps each `issue@revision` key to a name and optional byline, as in `"51@2": "Paper Lanterns · Starlight Studio"`. The `removed` list contains only the original issue numbers of removed projects.

Full records are grouped by original issue number in ranges of 100. For example, project #51 is in `entries/0-99/51.json` and the removal record for project #8 is in `removed/0-99/8.json`.

- In a project record, `tracking.source` holds the last confirmed repository data and `tracking.ownerId` identifies the owner. `tracking.patch` stores manual edits as a JSON Merge Patch. A `null` removes a field. Arrays are replaced in full.
- The top-level `display` points to images in `media/`, named by the published file’s SHA-256. The `sha256:` identifiers under `tracking` refer to the author’s originals. Unchanged originals reuse published images. An image is removed only after its last reference is gone and remains recoverable in Git history.

**Static Wiki index** — Whenever you publish or run **Sync index configuration**, the workflow generates the Wiki files and commits all changes together. Routine updates require no Wiki rebuild.

- The single entry point, `index.bjson` (v2), includes each project’s name, author, types, source platform, original issue number and revision, plus available English and Simplified Chinese names and bylines. It also includes all public fields for the 10 newest projects.
- Other listings are grouped by original issue number in ranges of 100. The Wiki filters and sorts the entire directory locally and loads the chunks needed for each page. Opening a card’s details requires no further request.
- Focusing the search box or opening a search link can fetch the remaining public details in one request. The Wiki searches both languages, names, bylines and project URLs locally. A page missing more than four chunks uses the same aggregate file. When only one chunk exists, it also serves as the search file. Images load as cards approach the viewport.
- Both detail and search files use `chunks/<sha256>.bjson`, where the hash is the file’s SHA-256 digest in 64 lowercase hexadecimal characters.

**Migrating from v1** — The updated workflows skip automatic sync and block publication on a v1 index until you run the migration. Versions 1 and 2 are incompatible, so coordinate the two repositories’ releases.

1. Configure EdgeOne first. Allow `^/chunks/([0-9a-f]{64}[.]bjson)$` in both access and origin rewrite rules and fetch the matching path on the `data` branch. Allow both `.webp` and `.avif` images. Use the same CORS and long-term caching settings for chunks as for `media/`. Keep a short cache lifetime for `/index.bjson` and purge only that URL when it changes.
2. To preview the expected files and sizes, run `node src/cli.mjs migrate-directory --dry-run` locally. This preview is available only from the CLI.
3. Manually run [Migrate extension directory and images](https://github.com/CraftEngine-Community/craftengine-extension-indexes/actions/workflows/optimize-media.yml) once on `main`. The workflow takes no inputs and publishes the directory, Wiki chunks and images together. It replaces an existing WebP only if it can verify the author’s original and the resulting AVIF is smaller.
4. Deploy the matching Wiki version immediately afterward. Verify that the index, chunks and images load. Users with the previous Wiki open should refresh their tabs. Once migration is verified, you can remove this one-time workflow.

</details>
