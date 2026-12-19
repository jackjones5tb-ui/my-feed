# My Feed

A personal news page. GitHub collects the news with pictures on its own every 30 minutes, with no AI and no payment.

## What lives where
- `index.html` is the page itself.
- `topics.json` is the list of topics. Edit it right on GitHub with the pencil icon, then press Commit; the page updates in a minute or two.
- `scripts/build.mjs` collects the news (Bing News, with Google News as a backup) and pictures from the articles.
- `.github/workflows/update.yml` is the schedule: every 30 minutes, plus a manual run button.
- `data.json` is created automatically. Don't edit it.

## Manual update
Actions → Update feed → Run workflow.
