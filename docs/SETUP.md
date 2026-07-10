# Hayfield Log Setup Guide

This guide wires together the website, Google Sheet, Apps Script service, and GitHub Pages deployment.

## 1. Install And Run Locally

```bash
npm install
npm run dev
```

The app works immediately with local browser storage. Sheet sync is optional until the backend is deployed.

## 2. Create The Google Sheet

1. Create a blank Google Sheet.
2. Rename it something like `Hayfield Log Data`.
3. Open `Extensions > Apps Script`.
4. Delete the starter code and paste in `scripts/google-apps-script/Code.gs`.
5. Save the Apps Script project.
6. Run `setupHayfieldSheet()` from the Apps Script editor.
7. Approve the requested permissions.

The setup function creates these tabs:

- `Fields`
- `Harvests`
- `Rain`
- `Fertilizer`
- `Tasks`
- `Settings`

It also creates an `API_TOKEN` script property. You can find it in Apps Script under `Project Settings > Script properties`, or in the execution log after `setupHayfieldSheet()` runs.

Manual fallback: import the CSV files from `google-sheet-template/` into tabs with the exact names above.

## 3. Deploy The Apps Script Web App

1. In Apps Script, select `Deploy > New deployment`.
2. Choose type `Web app`.
3. Set `Execute as` to `Me`.
4. Set `Who has access` to `Anyone`.
5. Click `Deploy`.
6. Copy the `/exec` Web App URL.

Every time you edit `Code.gs`, create a new deployment version or edit the existing deployment to point at the new version.

## 4. Configure The Website

For local development, copy `.env.example` to `.env`:

```bash
VITE_SHEET_WEB_APP_URL=https://script.google.com/macros/s/YOUR_DEPLOYMENT_ID/exec
VITE_SHEET_API_TOKEN=your-api-token
VITE_MAPBOX_ACCESS_TOKEN=your-mapbox-public-token
VITE_BASE_PATH=/
```

Then restart the dev server.

You can also paste the Web App URL and token directly into the app's Settings screen. Those values are stored in that browser.

## 5. Deploy To GitHub Pages

1. Push this project to a GitHub repository.
2. In the repository, open `Settings > Pages`.
3. Set `Build and deployment > Source` to `GitHub Actions`.
4. Open `Settings > Secrets and variables > Actions`, select the `Secrets` tab, and add one repository secret:
   - `VITE_MAPBOX_ACCESS_TOKEN`: a Mapbox public access token beginning with `pk.`.
5. Do not add `VITE_BASE_PATH`; the workflow calculates it from the repository name.
6. Open `Settings > Pages` and confirm the source is still set to `GitHub Actions`.
7. Run the `Deploy to GitHub Pages` workflow from the Actions tab, or push to `main`.

The workflow automatically sets the correct Vite base path for either a project page like `user.github.io/repo/` or a root page like `user.github.io`.
It stops before building and names any required deployment secret that is missing.
Open-Meteo supplies the weather forecast directly from the browser and does not require an API key. The Google Sheet URL and token are optional and are not included in the Pages build while Sheet sync is unused.

GitHub Secrets protect values in the repository and workflow logs, but every `VITE_` value is compiled into the static site and can be inspected in a visitor's browser. Use only a Mapbox public token here and restrict it to your GitHub Pages URL in Mapbox. A private credential requires a backend or serverless proxy; GitHub Pages cannot keep runtime secrets.

## 6. Optional Google Sheet Smoke Test

Skip this section when Google Sheet sync is not in use.

Open this in the browser, replacing the URL:

```text
https://script.google.com/macros/s/YOUR_DEPLOYMENT_ID/exec?action=health
```

Then test sync with:

```text
https://script.google.com/macros/s/YOUR_DEPLOYMENT_ID/exec?action=sync&token=YOUR_TOKEN
```

You should see JSON with `ok: true`.

In the website:

1. Open Settings and verify the Sheet status is configured.
2. Add or save a field.
3. Confirm a row appears in the `Fields` tab.
4. Log a harvest, rain entry, fertilizer entry, and task.
5. Confirm each row lands in the matching Sheet tab.

## 7. Operating Notes

- Draw each field boundary so the weather planner can use the center of that property area for field-specific forecasts.
- The map uses Mapbox satellite streets tiles and Mapbox forward geocoding for button-triggered place search.
- Draw field boundaries with the pencil map tool. Drawing a closed loop inside an existing field creates an exclusion, such as a pond, building lot, or wooded patch, and subtracts it from calculated acres.
- Rain totals combine manual gauge logs in the app with modeled Open-Meteo rainfall where a field has coordinates.
- Fertilizer cues are timing and nutrient-removal estimates. Use soil tests, extension guidance, and label rates before spreading.
- The API token is visible to anyone with access to the built website. Do not store sensitive financial, personal, or regulated data in this setup.

## References

- Google Apps Script Web Apps: https://developers.google.com/apps-script/guides/web
- Google Apps Script Content Service: https://developers.google.com/apps-script/guides/content
- GitHub Pages custom workflows: https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages
- Vite static deployment: https://vite.dev/guide/static-deploy
- Open-Meteo Forecast API: https://open-meteo.com/en/docs
- Mapbox GL JS: https://docs.mapbox.com/mapbox-gl-js/guides/
- Mapbox Geocoding API: https://docs.mapbox.com/api/search/geocoding/
