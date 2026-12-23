# RO Remote Monitor

Read-only dashboard for the private RO Companion remote monitor.

Live site: https://adrianszczesny0.github.io/ro-remote-dashboard/

## Local run

```bash
copy .env.example .env
npm install
npm run dev
```

Fill `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`. Never put a service role key in this app.

## GitHub Pages

This repository publishes only the dashboard. Repository secrets `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` are used by `.github/workflows/pages.yml`.
