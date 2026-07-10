export type LatLngPoint = {
  lat: number;
  lng: number;
};

export type Field = {
  id: string;
  name: string;
  acres: number;
  color: string;
  latitude?: number;
  longitude?: number;
  boundary: LatLngPoint[];
  holes?: LatLngPoint[][];
  fertilizerIntervalDays: number;
  active: boolean;
  notes: string;
  createdAt: string;
  updatedAt: string;
};

export type Harvest = {
  id: string;
  fieldId: string;
  mowDate: string;
  baleDate: string;
  baleCount: number;
  avgBaleWeightLb: number;
  totalTons: number;
  moisturePercent?: number;
  notes: string;
  createdAt: string;
  updatedAt: string;
};

export type RainLog = {
  id: string;
  fieldId: string;
  date: string;
  inches: number;
  source: 'manual' | 'weather' | 'gauge';
  notes: string;
  createdAt: string;
  updatedAt: string;
};

export type FertilizerLog = {
  id: string;
  fieldId: string;
  date: string;
  product: string;
  rate: string;
  cost: number;
  notes: string;
  createdAt: string;
  updatedAt: string;
};

export type FarmTask = {
  id: string;
  name: string;
  description: string;
  dueDate?: string;
  createdAt: string;
  updatedAt: string;
};

export type AppSettings = {
  farmName: string;
  defaultLatitude?: number;
  defaultLongitude?: number;
  sheetWebAppUrl: string;
  sheetApiToken: string;
};

export type FarmData = {
  fields: Field[];
  harvests: Harvest[];
  rainLogs: RainLog[];
  fertilizerLogs: FertilizerLog[];
  tasks: FarmTask[];
  settings: AppSettings;
};

export type SheetName = 'Fields' | 'Harvests' | 'Rain' | 'Fertilizer' | 'Tasks';

export type RemoteSheetData = {
  Fields?: Record<string, unknown>[];
  Harvests?: Record<string, unknown>[];
  Rain?: Record<string, unknown>[];
  Fertilizer?: Record<string, unknown>[];
  Tasks?: Record<string, unknown>[];
};
