import type {
  FarmData,
  FarmTask,
  FertilizerLog,
  Field,
  Harvest,
  RainLog,
  RemoteSheetData,
  SheetName,
} from '../types';

type SheetConfig = {
  url: string;
  token: string;
};

export function getSheetConfig(settings: FarmData['settings']): SheetConfig | null {
  const url = settings.sheetWebAppUrl || import.meta.env.VITE_SHEET_WEB_APP_URL || '';
  const token = settings.sheetApiToken || import.meta.env.VITE_SHEET_API_TOKEN || '';
  if (!url || !token || url.includes('YOUR_DEPLOYMENT_ID')) return null;
  return { url, token };
}

export async function fetchRemoteFarmData(config: SheetConfig): Promise<Omit<FarmData, 'settings'>> {
  const url = new URL(config.url);
  url.searchParams.set('action', 'sync');
  url.searchParams.set('token', config.token);
  let payload: Record<string, unknown>;

  try {
    const response = await fetch(url.toString(), { cache: 'no-store' });
    payload = await parseSheetResponse(response);
  } catch {
    payload = await fetchJsonp(url);
  }

  return decodeRemoteData((payload.data ?? payload) as RemoteSheetData);
}

export async function upsertRemoteRecord(
  config: SheetConfig,
  sheet: SheetName,
  record: Field | Harvest | RainLog | FertilizerLog | FarmTask,
) {
  return postSheetAction(config, {
    action: 'upsert',
    sheet,
    record: toSheetRecord(sheet, record),
  });
}

export async function deleteRemoteRecord(config: SheetConfig, sheet: SheetName, id: string) {
  return postSheetAction(config, {
    action: 'delete',
    sheet,
    id,
  });
}

async function postSheetAction(config: SheetConfig, payload: Record<string, unknown>) {
  const body = JSON.stringify({ ...payload, token: config.token });
  const request: RequestInit = {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain;charset=utf-8',
    },
    body,
    redirect: 'follow',
  };

  let response: Response;
  try {
    response = await fetch(config.url, request);
  } catch {
    await fetch(config.url, {
      ...request,
      mode: 'no-cors',
    });
    return { ok: true, opaque: true };
  }

  return parseSheetResponse(response);
}

async function parseSheetResponse(response: Response) {
  const text = await response.text();
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(text || `Sheet request failed: ${response.status}`);
  }

  if (!response.ok || payload.ok === false) {
    throw new Error(String(payload.error || `Sheet request failed: ${response.status}`));
  }

  return payload;
}

function decodeRemoteData(remote: RemoteSheetData): Omit<FarmData, 'settings'> {
  return {
    fields: (remote.Fields ?? []).map(fromFieldRow).filter((field) => field.active),
    harvests: (remote.Harvests ?? []).map(fromHarvestRow),
    rainLogs: (remote.Rain ?? []).map(fromRainRow),
    fertilizerLogs: (remote.Fertilizer ?? []).map(fromFertilizerRow),
    tasks: (remote.Tasks ?? []).map(fromTaskRow),
  };
}

function toSheetRecord(
  sheet: SheetName,
  record: Field | Harvest | RainLog | FertilizerLog | FarmTask,
): Record<string, unknown> {
  if (sheet === 'Fields') {
    const field = record as Field;
    return {
      ...field,
      boundaryJson: JSON.stringify({
        outer: field.boundary ?? [],
        holes: field.holes ?? [],
      }),
      latitude: field.latitude ?? '',
      longitude: field.longitude ?? '',
      active: field.active ? 'TRUE' : 'FALSE',
    };
  }

  if (sheet === 'Harvests') {
    return record as Harvest;
  }

  if (sheet === 'Rain') {
    return record as RainLog;
  }

  if (sheet === 'Fertilizer') {
    return record as FertilizerLog;
  }

  const task = record as FarmTask;
  return { ...task, dueDate: task.dueDate ?? '' };
}

function fromFieldRow(row: Record<string, unknown>): Field {
  const shape = parseBoundaryShape(row.boundaryJson);
  return {
    id: text(row.id),
    name: text(row.name),
    acres: num(row.acres),
    color: text(row.color) || '#5f8f3f',
    latitude: optionalNum(row.latitude),
    longitude: optionalNum(row.longitude),
    boundary: shape.outer,
    holes: shape.holes,
    fertilizerIntervalDays: num(row.fertilizerIntervalDays, 50),
    active: bool(row.active, true),
    notes: text(row.notes),
    createdAt: text(row.createdAt),
    updatedAt: text(row.updatedAt),
  };
}

function fromHarvestRow(row: Record<string, unknown>): Harvest {
  return {
    id: text(row.id),
    fieldId: text(row.fieldId),
    mowDate: text(row.mowDate),
    baleDate: text(row.baleDate),
    baleCount: num(row.baleCount),
    avgBaleWeightLb: num(row.avgBaleWeightLb),
    totalTons: num(row.totalTons),
    moisturePercent: optionalNum(row.moisturePercent),
    notes: text(row.notes),
    createdAt: text(row.createdAt),
    updatedAt: text(row.updatedAt),
  };
}

function fromRainRow(row: Record<string, unknown>): RainLog {
  const source = text(row.source) as RainLog['source'];
  return {
    id: text(row.id),
    fieldId: text(row.fieldId),
    date: text(row.date),
    inches: num(row.inches),
    source: source || 'manual',
    notes: text(row.notes),
    createdAt: text(row.createdAt),
    updatedAt: text(row.updatedAt),
  };
}

function fromFertilizerRow(row: Record<string, unknown>): FertilizerLog {
  return {
    id: text(row.id),
    fieldId: text(row.fieldId),
    date: text(row.date),
    product: text(row.product),
    rate: text(row.rate),
    cost: num(row.cost),
    notes: text(row.notes),
    createdAt: text(row.createdAt),
    updatedAt: text(row.updatedAt),
  };
}

function fromTaskRow(row: Record<string, unknown>): FarmTask {
  return {
    id: text(row.id),
    name: text(row.name),
    description: text(row.description),
    dueDate: text(row.dueDate) || undefined,
    createdAt: text(row.createdAt),
    updatedAt: text(row.updatedAt),
  };
}

function text(value: unknown) {
  return value === undefined || value === null ? '' : String(value);
}

function num(value: unknown, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function optionalNum(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function bool(value: unknown, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return String(value).toLowerCase() === 'true';
}

function parseBoundaryShape(value: unknown): { outer: Field['boundary']; holes: NonNullable<Field['holes']> } {
  if (!value) return { outer: [], holes: [] };
  try {
    const parsed = JSON.parse(String(value));
    if (Array.isArray(parsed)) {
      return { outer: parsed, holes: [] };
    }

    if (parsed && typeof parsed === 'object') {
      const shape = parsed as { outer?: unknown; holes?: unknown };
      return {
        outer: Array.isArray(shape.outer) ? shape.outer : [],
        holes: Array.isArray(shape.holes)
          ? shape.holes.filter((hole): hole is Field['boundary'] => Array.isArray(hole))
          : [],
      };
    }

    return { outer: [], holes: [] };
  } catch {
    return { outer: [], holes: [] };
  }
}

function fetchJsonp(url: URL): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const callbackName = `hayfieldLog_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const script = document.createElement('script');
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error('Sheet sync timed out'));
    }, 12000);

    function cleanup() {
      window.clearTimeout(timeout);
      script.remove();
      delete (window as unknown as Record<string, unknown>)[callbackName];
    }

    (window as unknown as Record<string, (payload: Record<string, unknown>) => void>)[
      callbackName
    ] = (payload) => {
      cleanup();
      if (payload.ok === false) {
        reject(new Error(String(payload.error || 'Sheet sync failed')));
      } else {
        resolve(payload);
      }
    };

    url.searchParams.set('callback', callbackName);
    script.src = url.toString();
    script.onerror = () => {
      cleanup();
      reject(new Error('Sheet sync failed'));
    };
    document.body.appendChild(script);
  });
}
