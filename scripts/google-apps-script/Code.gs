const SHEET_HEADERS = {
  Fields: [
    'id',
    'name',
    'acres',
    'color',
    'latitude',
    'longitude',
    'boundaryJson',
    'fertilizerIntervalDays',
    'active',
    'notes',
    'createdAt',
    'updatedAt',
  ],
  Harvests: [
    'id',
    'fieldId',
    'mowDate',
    'baleDate',
    'baleCount',
    'avgBaleWeightLb',
    'totalTons',
    'moisturePercent',
    'notes',
    'createdAt',
    'updatedAt',
  ],
  Rain: ['id', 'fieldId', 'date', 'inches', 'source', 'notes', 'createdAt', 'updatedAt'],
  Fertilizer: [
    'id',
    'fieldId',
    'date',
    'product',
    'rate',
    'cost',
    'notes',
    'createdAt',
    'updatedAt',
  ],
  Tasks: ['id', 'name', 'description', 'dueDate', 'createdAt', 'updatedAt'],
  Settings: ['key', 'value', 'notes'],
};

function setupHayfieldSheet() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();

  Object.keys(SHEET_HEADERS).forEach((sheetName) => {
    const sheet = getOrCreateSheet_(spreadsheet, sheetName);
    const headers = SHEET_HEADERS[sheetName];
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    sheet.autoResizeColumns(1, headers.length);
  });

  const settings = spreadsheet.getSheetByName('Settings');
  if (settings.getLastRow() < 2) {
    settings.getRange(2, 1, 4, 3).setValues([
      ['farmName', 'Hayfield Log', 'Displayed in the app header'],
      ['defaultLatitude', '', 'Optional farm center latitude'],
      ['defaultLongitude', '', 'Optional farm center longitude'],
      ['weatherProvider', 'Open-Meteo', 'No API key required'],
    ]);
  }

  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('API_TOKEN')) {
    props.setProperty('API_TOKEN', Utilities.getUuid());
  }

  Logger.log('Hayfield sheet setup complete.');
  Logger.log('API_TOKEN: ' + props.getProperty('API_TOKEN'));
}

function doGet(e) {
  return handleRequest_(e, 'GET');
}

function doPost(e) {
  return handleRequest_(e, 'POST');
}

function handleRequest_(e, method) {
  try {
    const payload = method === 'POST' ? parsePostPayload_(e) : e.parameter || {};
    const action = String(payload.action || 'sync').toLowerCase();

    if (action !== 'health') {
      validateToken_(payload.token);
    }

    if (action === 'health') {
      return json_({ ok: true, service: 'hayfield-log', time: new Date().toISOString() }, payload.callback);
    }

    if (action === 'sync') {
      return json_({ ok: true, data: syncData_() }, payload.callback);
    }

    if (action === 'upsert') {
      upsertRecord_(payload.sheet, payload.record);
      return json_({ ok: true, action: 'upsert', sheet: payload.sheet });
    }

    if (action === 'delete') {
      deleteRecord_(payload.sheet, payload.id);
      return json_({ ok: true, action: 'delete', sheet: payload.sheet, id: payload.id });
    }

    throw new Error('Unknown action: ' + action);
  } catch (error) {
    return json_({ ok: false, error: error.message || String(error) });
  }
}

function parsePostPayload_(e) {
  if (e.postData && e.postData.contents) {
    return JSON.parse(e.postData.contents);
  }

  if (e.parameter && e.parameter.payload) {
    return JSON.parse(e.parameter.payload);
  }

  return e.parameter || {};
}

function validateToken_(token) {
  const expected = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  if (!expected) {
    throw new Error('API_TOKEN script property is missing. Run setupHayfieldSheet first.');
  }

  if (String(token || '') !== expected) {
    throw new Error('Invalid API token.');
  }
}

function syncData_() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  const data = {};

  Object.keys(SHEET_HEADERS).forEach((sheetName) => {
    const sheet = getOrCreateSheet_(spreadsheet, sheetName);
    data[sheetName] = readSheetRows_(sheet, SHEET_HEADERS[sheetName]);
  });

  return data;
}

function upsertRecord_(sheetName, record) {
  const headers = requireSheetHeaders_(sheetName);
  if (!record || !record.id) {
    throw new Error('Record id is required.');
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = getOrCreateSheet_(spreadsheet, sheetName);
    ensureHeaders_(sheet, headers);

    const rowIndex = findRowById_(sheet, record.id);
    const row = headers.map((header) => normalizeCellValue_(record[header]));

    if (rowIndex) {
      sheet.getRange(rowIndex, 1, 1, headers.length).setValues([row]);
    } else {
      sheet.appendRow(row);
    }
  } finally {
    lock.releaseLock();
  }
}

function deleteRecord_(sheetName, id) {
  requireSheetHeaders_(sheetName);
  if (!id) {
    throw new Error('Record id is required.');
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
    if (!sheet) return;
    const rowIndex = findRowById_(sheet, id);
    if (rowIndex) {
      sheet.deleteRow(rowIndex);
    }
  } finally {
    lock.releaseLock();
  }
}

function readSheetRows_(sheet, headers) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  const values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  return values
    .filter((row) => row.some((value) => value !== '' && value !== null))
    .map((row) => {
      const item = {};
      headers.forEach((header, index) => {
        item[header] = formatValue_(row[index], header);
      });
      return item;
    });
}

function findRowById_(sheet, id) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;

  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let index = 0; index < ids.length; index += 1) {
    if (String(ids[index][0]) === String(id)) {
      return index + 2;
    }
  }

  return null;
}

function getOrCreateSheet_(spreadsheet, sheetName) {
  return spreadsheet.getSheetByName(sheetName) || spreadsheet.insertSheet(sheetName);
}

function ensureHeaders_(sheet, headers) {
  const range = sheet.getRange(1, 1, 1, headers.length);
  const existing = range.getValues()[0];
  const matches = headers.every((header, index) => existing[index] === header);
  if (!matches) {
    range.setValues([headers]);
    sheet.setFrozenRows(1);
  }
}

function requireSheetHeaders_(sheetName) {
  const headers = SHEET_HEADERS[sheetName];
  if (!headers) {
    throw new Error('Unsupported sheet: ' + sheetName);
  }
  return headers;
}

function normalizeCellValue_(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
}

function formatValue_(value, header) {
  if (value instanceof Date) {
    const timezone = Session.getScriptTimeZone() || 'Etc/UTC';
    const dateOnlyHeaders = ['mowDate', 'baleDate', 'date', 'dueDate'];
    if (dateOnlyHeaders.indexOf(header) >= 0) {
      return Utilities.formatDate(value, timezone, 'yyyy-MM-dd');
    }
    return Utilities.formatDate(value, timezone, "yyyy-MM-dd'T'HH:mm:ssXXX");
  }

  return value;
}

function json_(payload, callback) {
  const text = JSON.stringify(payload);
  if (callback) {
    const safeCallback = String(callback);
    if (!/^[A-Za-z_$][0-9A-Za-z_$]*(\.[A-Za-z_$][0-9A-Za-z_$]*)*$/.test(safeCallback)) {
      return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'Invalid callback.' }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    return ContentService.createTextOutput(safeCallback + '(' + text + ')').setMimeType(
      ContentService.MimeType.JAVASCRIPT,
    );
  }

  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.JSON);
}
