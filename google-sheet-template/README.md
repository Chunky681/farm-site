# Google Sheet Template

These CSV files are import-ready tab templates for the hayfield tracker.

The faster setup path is to create a blank Google Sheet, paste `scripts/google-apps-script/Code.gs` into Apps Script, and run `setupHayfieldSheet()`. That function creates the same tabs, headers, frozen header rows, default settings rows, and an API token.

If you prefer manual import, create one tab for each CSV file and keep the tab names exactly:

- `Fields`
- `Harvests`
- `Rain`
- `Fertilizer`
- `Tasks`
- `Settings`
