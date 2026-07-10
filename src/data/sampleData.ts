import type { FarmData } from '../types';

const now = new Date().toISOString();

export const sampleData: FarmData = {
  settings: {
    farmName: 'Hayfield Log',
    defaultLatitude: 39.8283,
    defaultLongitude: -98.5795,
    sheetWebAppUrl: import.meta.env.VITE_SHEET_WEB_APP_URL || '',
    sheetApiToken: import.meta.env.VITE_SHEET_API_TOKEN || '',
  },
  fields: [
    {
      id: 'field-north-meadow',
      name: 'North Meadow',
      acres: 18,
      color: '#5f8f3f',
      latitude: 39.8283,
      longitude: -98.5795,
      boundary: [],
      fertilizerIntervalDays: 55,
      active: true,
      notes: 'Good stand with a low wet corner.',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'field-creek-bottom',
      name: 'Creek Bottom',
      acres: 11.5,
      color: '#3d7b8f',
      latitude: 39.835,
      longitude: -98.565,
      boundary: [],
      fertilizerIntervalDays: 45,
      active: true,
      notes: '',
      createdAt: now,
      updatedAt: now,
    },
  ],
  harvests: [
    {
      id: 'harvest-sample-1',
      fieldId: 'field-north-meadow',
      mowDate: `${new Date().getFullYear()}-05-18`,
      baleDate: `${new Date().getFullYear()}-05-21`,
      baleCount: 42,
      avgBaleWeightLb: 950,
      totalTons: 19.95,
      moisturePercent: 14,
      notes: 'First cutting.',
      createdAt: now,
      updatedAt: now,
    },
  ],
  rainLogs: [
    {
      id: 'rain-sample-1',
      fieldId: 'field-north-meadow',
      date: localTodayISO(),
      inches: 0.32,
      source: 'gauge',
      notes: '',
      createdAt: now,
      updatedAt: now,
    },
  ],
  fertilizerLogs: [
    {
      id: 'fert-sample-1',
      fieldId: 'field-north-meadow',
      date: `${new Date().getFullYear()}-04-10`,
      product: '19-19-19',
      rate: '200 lb/ac',
      cost: 0,
      notes: '',
      createdAt: now,
      updatedAt: now,
    },
  ],
  tasks: [],
};

function localTodayISO() {
  const date = new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
