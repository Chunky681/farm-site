# Hayfield Log UI/UX Upgrade

## Overview

This frontend upgrade reorganizes Hayfield Log around the decisions and actions a producer repeats most often: checking today’s field outlook, managing field boundaries, reviewing weather, and recording work. The visual system and interaction patterns were rebuilt to feel consistent on desktop and mobile while keeping the existing local-storage, weather, Mapbox, and optional Google Sheets behavior intact.

The primary product principles were:

- Show the next useful decision before secondary data.
- Keep frequent logging fast and available from every screen.
- Commit field changes only after an explicit review and save.
- Use one clear location for each feature instead of repeating the same information across several pages.
- Treat a local save as success and report remote sync separately.
- Preserve comfortable touch targets and usable map space on small phones.

## Information architecture

The navigation is now limited to four destinations:

1. **Today** — best upcoming mowing opportunity, key farm metrics, field tasks, quick actions, and recent work.
2. **Fields** — map, field selection, useful field details, editing, creation, and archiving.
3. **Weather** — today’s forecast, the best drying window, daily outlook, rain context, and ranked mowing windows.
4. **Activity** — a unified rain, harvest, and fertilizer journal with filters and quick entry.

The previous global “Select fields” navigation item was removed. Field selection is now a contextual control in page headers, while Fields has its own visible field list.

## Implemented experience changes

### Today

- Replaced the card-heavy dashboard and decorative aerial preview with one prominent decision card for the **best upcoming mowing window**.
- Renamed the weather heuristic from “confidence” to the more accurate **drying score**.
- Replaced the incorrect harvested-acre calculation with stable metrics: managed acres, season production, farm production per managed acre, and selected-field rainfall.
- Added a short field-status list and an actionable checklist for boundary and fertility reviews.
- Added an honest example-data notice with “Keep exploring” and “Start fresh” choices.
- Added a compact recent-activity feed rather than repeating full log forms on the dashboard.

### Field management and creation

- Existing field editing and archiving are now reachable from the active Fields UI.
- The map is read-only during normal browsing, preventing accidental point-by-point changes to saved boundaries.
- Field creation and boundary editing use a draft session and commit only when the user presses Save.
- Draft sessions are stored separately in local storage and resume after a refresh.
- The creation flow is now two focused steps:

  1. **Outline** — automatically enters draw mode, explains tap/trace behavior, shows live acreage, and keeps the map visible.
  2. **Details** — asks for a required name, shows the acreage review, provides a color choice, and keeps fertility interval and notes under progressive disclosure.

- Users who cannot or do not want to draw can deliberately choose **Enter acres instead**.
- On mobile, the drawing sheet is compact and thumb-reachable. At 390×844 and 320×568 it uses 219 px of vertical space, leaving the majority of the map available.
- Destructive boundary clearing asks for confirmation; canceling a meaningful field draft also asks before discarding it.
- Field save feedback includes the field name and acreage, with an “Add another” shortcut after creation.

### Quick logging and Activity

- Added a global Quick log action on desktop and a prominent center action in the mobile navigation.
- Rain, harvest, fertilizer, and new-field actions share one consistent action sheet.
- Each log opens a mobile-friendly bottom sheet with the minimum required fields first.
- Less-frequent details such as rain source, cost, and notes are progressively disclosed.
- Harvest production is calculated from bale count and average bale weight instead of asking for three competing yield inputs.
- Forms now perform explicit validation, including positive amounts and bale dates that cannot precede mow dates.
- All records appear in one filterable Activity timeline.
- Deletions provide an Undo action and preserve local data if remote synchronization is unavailable.

### Weather

- Consolidated repeated forecast data into a clearly labeled Today forecast card and one best-window card.
- Shows the drying score alongside the reasons that drive it: three-day rain, rain chance, and maximum wind.
- Provides a horizontally scrollable seven-day forecast with a distinct Today state.
- Separates observed gauge context from forecast rain instead of presenting a multiplied farm-wide rain total.
- Provides loading, no-location, and retry states.

### Design system and responsiveness

- Introduced a consistent token system for color, typography, spacing, radii, borders, shadows, and semantic states.
- Rebuilt navigation as a labeled desktop sidebar and safe-area-aware mobile bottom bar.
- Standardized cards, buttons, inputs, status pills, empty states, dialogs, sheets, and toast feedback.
- Increased icon actions and map controls to comfortable touch sizes.
- Uses 16 px mobile form controls to avoid unwanted iOS input zoom.
- Added reduced-motion support, stronger focus treatment, semantic dialog roles, contained keyboard focus, inert modal backgrounds, accessible toolbar labels/states, live status feedback, and a skip link.
- Added Escape-key handling for open action sheets, log forms, and field setup.
- Resets scroll position when moving between primary screens.

### Performance and technical cleanup

- Removed the previous duplicated/dead render branches by replacing the oversized screen implementation with one coherent frontend flow.
- Lazy-loads FieldMap and Mapbox only when a map experience is opened. The initial application JavaScript dropped from roughly **2.03 MB to 221 KB** uncompressed; Mapbox now lives in a separate on-demand chunk.
- Corrected date helpers to use local calendar dates rather than UTC dates near midnight.
- Preserved optional Google Sheets synchronization while exposing visible local, syncing, connected, and error states.
- Updated the page and manifest theme colors to match the new interface.

## Data behavior

- Farm data remains stored under `hayfield-log:v1`.
- In-progress field setup is stored separately under `hayfield-log:field-draft:v1`.
- Local saves complete immediately. Sheet synchronization runs afterward when configured.
- A failed remote sync does not roll back a successful local change.
- Weather continues to use the field boundary center or a saved field coordinate.
- A manually entered acreage without a location is intentionally prompted to add an outline before field-specific weather is available.

## Verification completed

- Production TypeScript/Vite build passes.
- Desktop visual checks completed for Today, Fields, Weather, and Activity at 1440 px.
- Device-emulated checks completed for all four screens at 390×844.
- Today and the field-creation flow were also checked at 320×568.
- No document-level horizontal overflow was found at 390 px or 320 px. The Weather forecast intentionally scrolls inside its own container.
- Verified field browsing, map loading, mobile navigation, quick-action selection, and log composer layouts.
- Verified that a rain entry saves to local storage and appears in Activity.
- Verified empty-harvest validation and bale/mow date validation.
- Verified manual-acre field creation, save confirmation, local persistence, and scroll reset on navigation.
- Verified that field creation preserves usable drawing space on small phones.

## Recommended frontend roadmap

### 1. Offline-first reliability and trust

This should be the next release because it improves the product for real field conditions immediately.

- Add a service worker and offline application shell so the interface reloads without reception.
- Add an explicit offline/online state and a small pending-sync queue.
- Add JSON/CSV export, import, and local backup/restore.
- Add a conflict-safe sync review instead of replacing all local arrays when a remote sheet is loaded.
- Add a first-run setup flow that clearly separates an example farm from the user’s actual workspace.

### 2. Editable records and a stronger field journal

- Allow rain, harvest, and fertilizer records to be opened and edited from the timeline.
- Add field, activity-type, season, and date-range filters.
- Add attachments prepared locally for later backend support: field photos, bale tickets, soil tests, and receipts.
- Add a per-field season timeline that combines rain, cutting, yield, and fertility events.
- Add pinned notes and reusable operation templates for common products and bale sizes.

### 3. Actionable planning rather than passive reporting

- Turn weather windows into a lightweight work plan: “Plan mowing,” expected acres, equipment, and completion state.
- Add a Today task queue with snooze, complete, and assign-ready interactions.
- Explain every drying score with plain-language factors and show how forecast changes affect the plan.
- Add frontend notification preferences and in-app reminders for rain windows, drying windows, fertility review, and unbaled cuttings.
- Let users compare two candidate fields side by side before choosing where to mow.

### 4. More valuable field intelligence

- Add a field profile with forage type, stand year, target cutting interval, ownership/lease, and access notes.
- Visualize yield by cutting and season, not only one farm-wide average.
- Add cost-per-acre and cost-per-ton views using existing fertilizer and harvest records.
- Add optional soil-test targets and nutrient-removal explanations with clear disclaimers.
- Add a map/list toggle, field search, groups, and color legends for farms with many fields.
- Add deliberate map tools for pond/woods/building exclusions, boundary validation, GPS location, and GeoJSON/KML import/export.

### 5. Competitive workflow features

- Add a mobile “field mode” with extra-large actions, voice-note capture, and one-handed logging.
- Add equipment readiness and maintenance checklists tied to planned work.
- Add frontend crew views and assignment states that can later connect to accounts and permissions.
- Add shareable read-only field and work summaries for landowners, agronomists, or contractors.
- Add customizable farm dashboards so producers can emphasize yield, cost, weather, or work completion.
- Add a command/search palette for experienced users with many fields and records.

### 6. Product quality foundation

- Add component and interaction tests for the field wizard, log validation, deletion undo, date handling, and local persistence.
- Add automated accessibility checks and regression coverage for dialog focus containment and restoration.
- Add visual regression coverage at 320, 390, 768, 1024, and 1440 px.
- Add route-level error boundaries and telemetry-ready frontend error reporting.
- Add full PWA icon sizes and install guidance only after offline caching is implemented.

## Known limitations intentionally left for later

- Mapbox remains a large on-demand dependency, though it no longer affects initial application startup.
- The app does not yet have a service worker, so local records persist offline but the application shell is not yet guaranteed to reload offline.
- Manual acreage does not imply a weather location; the user must add a boundary later.
- Google Sheets synchronization now merges records local-first and sequences mutations, but it still needs conflict UI and durable tombstones before multi-device use.
