import type { FarmData, FertilizerLog, Field, Harvest, LatLngPoint, RainLog } from '../types';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const EARTH_RADIUS_METERS = 6378137;
const SQUARE_METERS_PER_ACRE = 4046.8564224;

export function todayISO(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function parseISODate(value: string) {
  return new Date(`${value}T00:00:00`);
}

export function daysBetween(start: string, end = todayISO()) {
  const startTime = parseISODate(start).getTime();
  const endTime = parseISODate(end).getTime();
  return Math.max(0, Math.round((endTime - startTime) / MS_PER_DAY));
}

export function formatDate(value?: string) {
  if (!value) return 'Not set';
  const date = parseISODate(value);
  if (Number.isNaN(date.getTime())) return 'Not set';
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(date);
}

export function formatNumber(value: number, digits = 1) {
  return new Intl.NumberFormat(undefined, {
    maximumFractionDigits: digits,
    minimumFractionDigits: value % 1 === 0 ? 0 : Math.min(digits, 1),
  }).format(Number.isFinite(value) ? value : 0);
}

export function calculatePolygonAcres(boundary: LatLngPoint[]) {
  if (boundary.length < 3) return 0;

  const areaSquareMeters =
    Math.abs(
      boundary.reduce((sum, point, index) => {
        const next = boundary[(index + 1) % boundary.length];
        const lonDelta = toRadians(next.lng - point.lng);
        return sum + lonDelta * (2 + Math.sin(toRadians(point.lat)) + Math.sin(toRadians(next.lat)));
      }, 0) *
        EARTH_RADIUS_METERS *
        EARTH_RADIUS_METERS,
    ) / 2;

  return areaSquareMeters / SQUARE_METERS_PER_ACRE;
}

export function getCalculatedFieldAcres(field: Field) {
  const calculatedAcres = calculatePolygonAcres(field.boundary);
  const holeAcres = (field.holes ?? []).reduce(
    (sum, hole) => sum + calculatePolygonAcres(hole),
    0,
  );
  const netAcres = Math.max(0, calculatedAcres - holeAcres);
  return calculatedAcres > 0 ? netAcres : Number(field.acres || 0);
}

export function calculateBoundaryCenter(boundary: LatLngPoint[]): LatLngPoint | undefined {
  if (!boundary.length) return undefined;

  if (boundary.length < 3) {
    return averageBoundaryPoint(boundary);
  }

  let twiceArea = 0;
  let centroidLat = 0;
  let centroidLng = 0;

  boundary.forEach((point, index) => {
    const next = boundary[(index + 1) % boundary.length];
    const cross = point.lng * next.lat - next.lng * point.lat;
    twiceArea += cross;
    centroidLng += (point.lng + next.lng) * cross;
    centroidLat += (point.lat + next.lat) * cross;
  });

  if (Math.abs(twiceArea) < 0.0000000001) {
    return averageBoundaryPoint(boundary);
  }

  return {
    lat: Number((centroidLat / (3 * twiceArea)).toFixed(6)),
    lng: Number((centroidLng / (3 * twiceArea)).toFixed(6)),
  };
}

export function getFieldWeatherPoint(field: Field): LatLngPoint | undefined {
  const boundaryCenter = calculateBoundaryCenter(field.boundary);
  if (isValidMapPoint(boundaryCenter)) return boundaryCenter;

  const savedPoint = { lat: field.latitude, lng: field.longitude };
  return isValidMapPoint(savedPoint) ? savedPoint : undefined;
}

function isValidMapPoint(
  point: { lat?: number; lng?: number } | undefined,
): point is LatLngPoint {
  return Boolean(
    point &&
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lng) &&
    point.lat! >= -90 &&
    point.lat! <= 90 &&
    point.lng! >= -180 &&
    point.lng! <= 180
  );
}

export function harvestTons(harvest: Harvest) {
  if (harvest.totalTons > 0) return harvest.totalTons;
  return (harvest.baleCount * harvest.avgBaleWeightLb) / 2000;
}

export function getFieldHarvests(fieldId: string, harvests: Harvest[]) {
  return harvests
    .filter((harvest) => harvest.fieldId === fieldId)
    .sort((a, b) => b.baleDate.localeCompare(a.baleDate));
}

export function getFieldRain(fieldId: string, rainLogs: RainLog[]) {
  return rainLogs
    .filter((rain) => rain.fieldId === fieldId)
    .sort((a, b) => b.date.localeCompare(a.date));
}

export function getFieldFertilizer(fieldId: string, fertilizerLogs: FertilizerLog[]) {
  return fertilizerLogs
    .filter((log) => log.fieldId === fieldId)
    .sort((a, b) => b.date.localeCompare(a.date));
}

export function rainTotalSince(logs: RainLog[], fieldId: string, days: number) {
  const cutoff = todayISO(new Date(Date.now() - Math.max(0, days - 1) * MS_PER_DAY));
  return logs
    .filter((log) => log.fieldId === fieldId && log.date >= cutoff)
    .reduce((sum, log) => sum + Number(log.inches || 0), 0);
}

export function getFieldStats(field: Field, data: FarmData) {
  const harvests = getFieldHarvests(field.id, data.harvests);
  const fertilizers = getFieldFertilizer(field.id, data.fertilizerLogs);
  const totalTons = harvests.reduce((sum, harvest) => sum + harvestTons(harvest), 0);
  const averageTonsPerCutting = harvests.length ? totalTons / harvests.length : 0;
  const acres = getCalculatedFieldAcres(field);
  const averageTonsPerAcre = acres ? averageTonsPerCutting / acres : 0;
  const latestHarvest = harvests[0];
  const latestFertilizer = fertilizers[0];
  const latestRain7 = rainTotalSince(data.rainLogs, field.id, 7);
  const lastHarvestTons = latestHarvest ? harvestTons(latestHarvest) : 0;
  const daysSinceFertilizer = latestFertilizer ? daysBetween(latestFertilizer.date) : undefined;
  const harvestedSinceFertilizer =
    latestHarvest && latestFertilizer
      ? latestHarvest.baleDate > latestFertilizer.date
      : Boolean(latestHarvest);

  return {
    harvestCount: harvests.length,
    totalTons,
    averageTonsPerCutting,
    averageTonsPerAcre,
    latestHarvest,
    latestFertilizer,
    latestRain7,
    lastHarvestTons,
    daysSinceFertilizer,
    harvestedSinceFertilizer,
    fertilizerDue:
      harvestedSinceFertilizer ||
      (typeof daysSinceFertilizer === 'number' &&
        daysSinceFertilizer >= field.fertilizerIntervalDays),
    removalEstimate: {
      nitrogenLb: lastHarvestTons * 50,
      phosphateLb: lastHarvestTons * 15,
      potashLb: lastHarvestTons * 50,
    },
  };
}

export function getFarmSummary(data: FarmData) {
  const activeFields = data.fields.filter((field) => field.active);
  const activeFieldIds = new Set(activeFields.map((field) => field.id));
  const acres = activeFields.reduce((sum, field) => sum + getCalculatedFieldAcres(field), 0);
  const season = new Date().getFullYear().toString();
  const seasonHarvests = data.harvests.filter(
    (harvest) => harvest.baleDate.startsWith(season) && activeFieldIds.has(harvest.fieldId),
  );
  const tons = seasonHarvests.reduce((sum, harvest) => sum + harvestTons(harvest), 0);

  return {
    fieldCount: activeFields.length,
    acres,
    seasonTons: tons,
    avgTonsPerAcre: acres ? tons / acres : 0,
    fertilizerDueCount: activeFields.filter((field) => getFieldStats(field, data).fertilizerDue)
      .length,
  };
}

function toRadians(degrees: number) {
  return (degrees * Math.PI) / 180;
}

function averageBoundaryPoint(boundary: LatLngPoint[]): LatLngPoint {
  const total = boundary.reduce(
    (sum, point) => ({
      lat: sum.lat + point.lat,
      lng: sum.lng + point.lng,
    }),
    { lat: 0, lng: 0 },
  );

  return {
    lat: Number((total.lat / boundary.length).toFixed(6)),
    lng: Number((total.lng / boundary.length).toFixed(6)),
  };
}
