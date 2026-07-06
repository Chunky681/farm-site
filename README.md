# Hayfield Log

A mobile-first hay field tracker for a small farm: field mapping, mowing and baling logs, yield averages, rain gauge entries, fertilizer timing cues, and weather-based mowing windows.

## What Is Included

- Static React/Vite website that can run on GitHub Pages.
- Local browser storage for offline or demo use.
- Google Sheets sync through a Google Apps Script web app.
- Import-ready Google Sheet CSV tabs in `google-sheet-template/`.
- Apps Script backend in `scripts/google-apps-script/Code.gs`.
- GitHub Actions deployment workflow in `.github/workflows/deploy.yml`.
- Full setup guide in `docs/SETUP.md`.

## Free Stack

- Hosting: GitHub Pages
- Database: Google Sheets
- Backend: Google Apps Script Web App
- Weather: Open-Meteo forecast API, no API key
- Map: Leaflet with OpenStreetMap tiles

## Local Development

```bash
npm install
npm run dev
```

Copy `.env.example` to `.env` when you have your Apps Script Web App URL and token.

```bash
VITE_SHEET_WEB_APP_URL=https://script.google.com/macros/s/YOUR_DEPLOYMENT_ID/exec
VITE_SHEET_API_TOKEN=your-token
```

## Production Build

```bash
npm run build
```

The built site is emitted to `dist/`.

## Important Note

The Sheet API token is bundled into the browser app for convenience. Treat it as light access control for a private low-risk farm tool, not as strong security for sensitive information.
