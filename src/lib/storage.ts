import { sampleData } from '../data/sampleData';
import type { FarmData } from '../types';

const STORAGE_KEY = 'hayfield-log:v1';

export function createId(prefix: string) {
  const id =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}-${id}`;
}

export function loadFarmData(): FarmData {
  const stored = localStorage.getItem(STORAGE_KEY);
  if (!stored) {
    return sampleData;
  }

  try {
    const parsed = JSON.parse(stored) as Partial<FarmData>;
    return {
      fields: parsed.fields ?? [],
      harvests: parsed.harvests ?? [],
      rainLogs: parsed.rainLogs ?? [],
      fertilizerLogs: parsed.fertilizerLogs ?? [],
      tasks: parsed.tasks ?? [],
      settings: {
        ...sampleData.settings,
        ...(parsed.settings ?? {}),
        sheetWebAppUrl:
          parsed.settings?.sheetWebAppUrl ||
          import.meta.env.VITE_SHEET_WEB_APP_URL ||
          '',
        sheetApiToken:
          parsed.settings?.sheetApiToken ||
          import.meta.env.VITE_SHEET_API_TOKEN ||
          '',
      },
    };
  } catch {
    return sampleData;
  }
}

export function saveFarmData(data: FarmData) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

export function resetFarmData() {
  localStorage.removeItem(STORAGE_KEY);
  return sampleData;
}
