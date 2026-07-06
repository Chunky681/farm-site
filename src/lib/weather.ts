export type WeatherDay = {
  date: string;
  precipitationInches: number;
  precipitationProbability: number;
  windMph: number;
  highF: number;
  lowF: number;
};

export type MowWindow = {
  startDate: string;
  score: number;
  label: 'Strong' | 'Watch' | 'Poor';
  threeDayRain: number;
  maxRainChance: number;
  maxWindMph: number;
};

export type FieldWeather = {
  updatedAt: string;
  days: WeatherDay[];
  windows: MowWindow[];
};

async function withTimeout<T>(
  promise: Promise<T>,
  controller: AbortController,
  timeoutMs: number,
): Promise<T> {
  let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = globalThis.setTimeout(() => {
      controller.abort();
      reject(new Error('Weather request timed out'));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } catch (error) {
    const isAbortError =
      typeof DOMException !== 'undefined' &&
      error instanceof DOMException &&
      error.name === 'AbortError';
    if (isAbortError) {
      throw new Error('Weather request timed out');
    }
    throw error;
  } finally {
    if (timeout) {
      globalThis.clearTimeout(timeout);
    }
  }
}

export async function fetchFieldWeather(
  latitude: number,
  longitude: number,
  timeoutMs = 12000,
): Promise<FieldWeather> {
  const params = new URLSearchParams({
    latitude: latitude.toString(),
    longitude: longitude.toString(),
    daily:
      'precipitation_sum,precipitation_probability_max,wind_speed_10m_max,temperature_2m_max,temperature_2m_min',
    temperature_unit: 'fahrenheit',
    wind_speed_unit: 'mph',
    precipitation_unit: 'inch',
    forecast_days: '7',
    past_days: '7',
    timezone: 'auto',
  });

  const controller = new AbortController();
  const startedAt = Date.now();

  let json: { daily?: Record<string, unknown[]> };
  const requestUrl = `https://api.open-meteo.com/v1/forecast?${params.toString()}`;
  const response = await withTimeout(
    fetch(requestUrl, {
      signal: controller.signal,
    }),
    controller,
    timeoutMs,
  );

  if (!response.ok) {
    throw new Error(`Weather request failed: ${response.status}`);
  }

  const remainingTimeoutMs = Math.max(1000, timeoutMs - (Date.now() - startedAt));
  json = await withTimeout(
    response.json() as Promise<{ daily?: Record<string, unknown[]> }>,
    controller,
    remainingTimeoutMs,
  );

  const daily = json.daily ?? {};
  const times = Array.isArray(daily.time) ? daily.time.map(String) : [];
  const days: WeatherDay[] = times.map((date: string, index: number) => ({
    date,
    precipitationInches: Number(daily.precipitation_sum?.[index] ?? 0),
    precipitationProbability: Number(daily.precipitation_probability_max?.[index] ?? 0),
    windMph: Number(daily.wind_speed_10m_max?.[index] ?? 0),
    highF: Number(daily.temperature_2m_max?.[index] ?? 0),
    lowF: Number(daily.temperature_2m_min?.[index] ?? 0),
  }));

  if (!days.length) {
    throw new Error('Weather service returned no daily forecast');
  }

  return {
    updatedAt: new Date().toISOString(),
    days,
    windows: scoreMowWindows(days),
  };
}

export function scoreMowWindows(days: WeatherDay[]): MowWindow[] {
  const today = new Date().toISOString().slice(0, 10);
  const future = days.filter((day) => day.date >= today);
  const windows: MowWindow[] = [];

  future.forEach((day, index) => {
    const span = future.slice(index, index + 3);
    if (span.length < 3) return;

    const threeDayRain = span.reduce((sum, item) => sum + item.precipitationInches, 0);
    const maxRainChance = Math.max(...span.map((item) => item.precipitationProbability));
    const maxWindMph = Math.max(...span.map((item) => item.windMph));
    const windPenalty = maxWindMph > 22 ? (maxWindMph - 22) * 1.5 : 0;
    const score = Math.max(
      0,
      Math.round(100 - threeDayRain * 180 - maxRainChance * 0.75 - windPenalty),
    );

    windows.push({
      startDate: day.date,
      score,
      label: score >= 72 ? 'Strong' : score >= 50 ? 'Watch' : 'Poor',
      threeDayRain,
      maxRainChance,
      maxWindMph,
    });
  });

  return windows.sort((a, b) => b.score - a.score).slice(0, 3);
}
