# Restore `site/guild-profile.html`

The string `11beb5b9b75afedb1e75aabb7f45e1ab694ef228` is a **GitHub blob SHA** (file content hash), **not** a Cloudflare deployment ID.

Cloudflare Pages only redeploys after GitHub has the correct file.

## Option A — GitHub website (easiest)

1. Open: https://github.com/xixibox-debug/67-bot/commits/main/site/guild-profile.html
2. Find a commit **before** the broken ones (look for messages like `PLACEHOLDER` / `emergency restore` / `loading…`).
3. Prefer the last good full page (file size ~28KB, contains `function openModal` and inline script).
4. Open that commit → `site/guild-profile.html` → **⋯** → **View file** / **Restore this file** / copy contents into current file and commit.

Direct history:
https://github.com/xixibox-debug/67-bot/commits/main/site/guild-profile.html

## Option B — local git

```bash
cd 67-bot
git fetch origin
# list recent versions of the file
git log --oneline -15 -- site/guild-profile.html

# restore the last known-good content (example blob from before breakage)
git show 11beb5b9b75afedb1e75aabb7f45e1ab694ef228 > site/guild-profile.html

# or restore from a specific commit that still had the full file:
# git checkout <good-commit-sha> -- site/guild-profile.html

git add site/guild-profile.html
git commit -m "restore full guild-profile.html"
git push origin main
```

After push, wait for **Cloudflare Pages** deploy (1–3 min), then hard-refresh the site.

## What not to use

- Cloudflare dashboard "version" / deployment ID ≠ that blob SHA
- Do not restore from the commits titled with PLACEHOLDER / restoring… / emergency shell only
