import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Beaker,
  CircleCheck,
  ClipboardList,
  CloudRain,
  CloudSun,
  Droplets,
  Leaf,
  Map,
  Package,
  Plus,
  RefreshCcw,
  Save,
  Scissors,
  Settings,
  Trash2,
  Wifi,
  WifiOff,
  type LucideIcon,
} from 'lucide-react';
import { FieldMap } from './components/FieldMap';
import {
  formatDate,
  formatNumber,
  calculateBoundaryCenter,
  getFieldRain,
  getFarmSummary,
  getCalculatedFieldAcres,
  getFieldWeatherPoint,
  getFieldStats,
  harvestTons,
  rainTotalSince,
  todayISO,
} from './lib/calculations';
import {
  deleteRemoteRecord,
  fetchRemoteFarmData,
  getSheetConfig,
  upsertRemoteRecord,
} from './lib/sheetsClient';
import { createId, loadFarmData, resetFarmData, saveFarmData } from './lib/storage';
import { fetchFieldWeather, type FieldWeather, type MowWindow, type WeatherDay } from './lib/weather';
import type { FarmData, FertilizerLog, Field, Harvest, LatLngPoint, RainLog, SheetName } from './types';

type MainTab = 'rain' | 'harvest' | 'planner';
type SyncStatus = 'local' | 'syncing' | 'online' | 'error';
type WeatherLoadState = {
  status: 'loading' | 'ready' | 'error';
  pointKey: string;
  startedAt?: number;
  message?: string;
};

const fieldColors = ['#5f8f3f', '#3d7b8f', '#c58b2d', '#8b5d3b', '#734c91', '#a84d3d'];
const ALL_FIELDS_VALUE = '__all_fields__';

function makeFieldDraft(): Field {
  const now = new Date().toISOString();
  return {
    id: createId('field'),
    name: '',
    acres: 0,
    forageType: 'Mixed grass',
    color: fieldColors[0],
    boundary: [],
    targetYieldTonsPerAcre: 2.5,
    fertilizerIntervalDays: 50,
    active: true,
    notes: '',
    createdAt: now,
    updatedAt: now,
  };
}

function weatherPointKey(fieldId: string, point: LatLngPoint) {
  return `${fieldId}:${point.lat.toFixed(6)}:${point.lng.toFixed(6)}`;
}

function App() {
  const [data, setData] = useState<FarmData>(() => loadFarmData());
  const [mainTab, setMainTab] = useState<MainTab>('rain');
  const [selectedFieldId, setSelectedFieldId] = useState<string | undefined>();
  const [fieldDraft, setFieldDraft] = useState<Field>(() => makeFieldDraft());
  const [isCreatingField, setIsCreatingField] = useState(false);
  const [fieldFormError, setFieldFormError] = useState('');
  const [sync, setSync] = useState<{ status: SyncStatus; message: string }>({
    status: getSheetConfig(loadFarmData().settings) ? 'online' : 'local',
    message: getSheetConfig(loadFarmData().settings) ? 'Sheet ready' : 'Local only',
  });
  const [weatherByField, setWeatherByField] = useState<Record<string, FieldWeather>>({});
  const [weatherLoadByField, setWeatherLoadByField] = useState<Record<string, WeatherLoadState>>({});
  const [weatherRetryNonce, setWeatherRetryNonce] = useState(0);
  const [harvestDraft, setHarvestDraft] = useState({
    fieldId: '',
    mowDate: todayISO(),
    baleDate: todayISO(),
    baleCount: '',
    avgBaleWeightLb: '900',
    totalTons: '',
    notes: '',
  });
  const [rainDraft, setRainDraft] = useState({
    fieldId: '',
    date: todayISO(),
    inches: '',
    source: 'gauge' as RainLog['source'],
    notes: '',
  });
  const [fertilizerDraft, setFertilizerDraft] = useState({
    fieldId: '',
    date: todayISO(),
    product: '',
    rate: '',
    cost: '',
    notes: '',
  });
  const [settingsDraft, setSettingsDraft] = useState(data.settings);
  const autoSyncedRef = useRef(false);
  const weatherRequestsRef = useRef(new Set<string>());

  const activeFields = useMemo(() => data.fields.filter((field) => field.active), [data.fields]);
  const selectedSavedField = activeFields.find((field) => field.id === selectedFieldId);
  const selectedField = isCreatingField ? fieldDraft : selectedSavedField ?? activeFields[0];
  const mapFields = useMemo(() => {
    if (!isCreatingField) return activeFields;
    return [
      ...activeFields,
      {
        ...fieldDraft,
        name: fieldDraft.name.trim() || 'New field draft',
      },
    ];
  }, [activeFields, fieldDraft, isCreatingField]);
  const summary = useMemo(() => getFarmSummary(data), [data]);
  const sheetConfig = useMemo(() => getSheetConfig(data.settings), [data.settings]);

  const commit = useCallback((next: FarmData) => {
    setData(next);
    saveFarmData(next);
  }, []);

  const pushRecord = useCallback(
    async (sheet: SheetName, record: Field | Harvest | RainLog | FertilizerLog) => {
      const config = getSheetConfig(data.settings);
      if (!config) {
        setSync({ status: 'local', message: 'Local only' });
        return;
      }

      setSync({ status: 'syncing', message: 'Saving' });
      try {
        await upsertRemoteRecord(config, sheet, record);
        setSync({ status: 'online', message: 'Saved' });
      } catch (error) {
        setSync({
          status: 'error',
          message: error instanceof Error ? error.message : 'Sheet sync failed',
        });
      }
    },
    [data.settings],
  );

  const deleteRecord = useCallback(
    async (sheet: SheetName, id: string) => {
      const config = getSheetConfig(data.settings);
      if (!config) {
        setSync({ status: 'local', message: 'Local only' });
        return;
      }

      setSync({ status: 'syncing', message: 'Deleting' });
      try {
        await deleteRemoteRecord(config, sheet, id);
        setSync({ status: 'online', message: 'Deleted' });
      } catch (error) {
        setSync({
          status: 'error',
          message: error instanceof Error ? error.message : 'Sheet sync failed',
        });
      }
    },
    [data.settings],
  );

  const syncFromSheet = useCallback(async () => {
    const config = getSheetConfig(data.settings);
    if (!config) {
      setSync({ status: 'local', message: 'Local only' });
      return;
    }

    setSync({ status: 'syncing', message: 'Syncing' });
    try {
      const remote = await fetchRemoteFarmData(config);
      const next: FarmData = {
        ...data,
        ...remote,
        settings: data.settings,
      };
      commit(next);
      setSync({ status: 'online', message: 'Synced' });
    } catch (error) {
      setSync({
        status: 'error',
        message: error instanceof Error ? error.message : 'Sheet sync failed',
      });
    }
  }, [commit, data]);

  useEffect(() => {
    if (!isCreatingField && !selectedFieldId && activeFields.length) {
      setSelectedFieldId(activeFields[0].id);
    }
  }, [activeFields, isCreatingField, selectedFieldId]);

  useEffect(() => {
    if (isCreatingField) return;
    const fieldToEdit = selectedSavedField ?? activeFields[0];
    if (!fieldToEdit) return;
    setFieldDraft(fieldToEdit);
    setFieldFormError('');
  }, [activeFields, isCreatingField, selectedSavedField]);

  useEffect(() => {
    if (!activeFields.length) return;

    const selectedActiveField = activeFields.find((field) => field.id === selectedFieldId);
    const fallbackFieldId = selectedActiveField?.id ?? activeFields[0].id;

    if (!activeFields.some((field) => field.id === harvestDraft.fieldId)) {
      setHarvestDraft((draft) => ({ ...draft, fieldId: fallbackFieldId }));
    }

    if (rainDraft.fieldId !== ALL_FIELDS_VALUE && !activeFields.some((field) => field.id === rainDraft.fieldId)) {
      setRainDraft((draft) => ({ ...draft, fieldId: fallbackFieldId }));
    }

    if (!activeFields.some((field) => field.id === fertilizerDraft.fieldId)) {
      setFertilizerDraft((draft) => ({ ...draft, fieldId: fallbackFieldId }));
    }
  }, [
    activeFields,
    fertilizerDraft.fieldId,
    harvestDraft.fieldId,
    rainDraft.fieldId,
    selectedFieldId,
  ]);

  useEffect(() => {
    setSettingsDraft(data.settings);
  }, [data.settings]);

  useEffect(() => {
    if (!sheetConfig || autoSyncedRef.current) return;
    autoSyncedRef.current = true;
    void syncFromSheet();
  }, [sheetConfig, syncFromSheet]);

  useEffect(() => {
    activeFields.forEach((field) => {
      const weatherPoint = getFieldWeatherPoint(field);
      if (!weatherPoint) return;
      const key = weatherPointKey(field.id, weatherPoint);
      const loadState = weatherLoadByField[field.id];
      const hasCurrentWeather = Boolean(weatherByField[field.id]);

      if (loadState?.pointKey === key) {
        if (loadState.status === 'ready' && hasCurrentWeather) return;
        if (loadState.status === 'error') return;
        if (loadState.status === 'loading' && weatherRequestsRef.current.has(key)) return;
      }

      if (weatherRequestsRef.current.has(key)) return;
      weatherRequestsRef.current.add(key);
      setWeatherLoadByField((current) => ({
        ...current,
        [field.id]: { status: 'loading', pointKey: key, startedAt: Date.now() },
      }));

      void fetchFieldWeather(weatherPoint.lat, weatherPoint.lng)
        .then((weather) => {
          setWeatherByField((current) => ({ ...current, [field.id]: weather }));
          setWeatherLoadByField((current) => ({
            ...current,
            [field.id]: { status: 'ready', pointKey: key },
          }));
        })
        .catch((error) => {
          setWeatherLoadByField((current) => ({
            ...current,
            [field.id]: {
              status: 'error',
              pointKey: key,
              message: error instanceof Error ? error.message : 'Weather request failed',
            },
          }));
        })
        .finally(() => {
          weatherRequestsRef.current.delete(key);
        });
    });
  }, [activeFields, weatherByField, weatherLoadByField, weatherRetryNonce]);

  function upsertField(field: Field) {
    if (!field.name.trim()) {
      setFieldFormError('Field name is required.');
      return;
    }

    const now = new Date().toISOString();
    const calculatedAcres = getCalculatedFieldAcres(field);
    const weatherPoint = calculateBoundaryCenter(field.boundary);
    const stamped = {
      ...field,
      name: field.name.trim(),
      acres: calculatedAcres || Number(field.acres || 0),
      latitude: weatherPoint?.lat,
      longitude: weatherPoint?.lng,
      targetYieldTonsPerAcre: Number(field.targetYieldTonsPerAcre || 0),
      fertilizerIntervalDays: Number(field.fertilizerIntervalDays || 45),
      active: true,
      createdAt: field.createdAt || now,
      updatedAt: now,
    };

    const exists = data.fields.some((item) => item.id === stamped.id);
    const next = {
      ...data,
      fields: exists
        ? data.fields.map((item) => (item.id === stamped.id ? stamped : item))
        : [...data.fields, stamped],
    };
    commit(next);
    setSelectedFieldId(stamped.id);
    setIsCreatingField(false);
    setFieldFormError('');
    void pushRecord('Fields', stamped);
  }

  function archiveField(field: Field) {
    if (!window.confirm(`Archive ${field.name}?`)) return;
    const stamped = { ...field, active: false, updatedAt: new Date().toISOString() };
    const next = {
      ...data,
      fields: data.fields.map((item) => (item.id === field.id ? stamped : item)),
    };
    commit(next);
    void pushRecord('Fields', stamped);
  }

  function updateFieldBoundary(fieldId: string, boundary: LatLngPoint[], holes?: LatLngPoint[][]) {
    if (isCreatingField && fieldDraft.id === fieldId) {
      const nextDraft = {
        ...fieldDraft,
        boundary,
        holes: holes ?? fieldDraft.holes ?? [],
      };
      setFieldDraft((draft) => ({
        ...draft,
        boundary: nextDraft.boundary,
        holes: nextDraft.holes,
        acres: getCalculatedFieldAcres(nextDraft),
      }));
      return;
    }

    const field = data.fields.find((item) => item.id === fieldId);
    if (!field) return;
    const nextField = {
      ...field,
      boundary,
      holes: holes ?? field.holes ?? [],
    };
    upsertField({ ...nextField, acres: getCalculatedFieldAcres(nextField) });
  }

  function startFieldDraft() {
    const draft = makeFieldDraft();
    setFieldDraft(draft);
    setIsCreatingField(true);
    setFieldFormError('');
    setSelectedFieldId(draft.id);
  }

  function selectSavedField(fieldId: string) {
    setIsCreatingField(false);
    setFieldFormError('');
    setSelectedFieldId(fieldId);
    setHarvestDraft((draft) => ({ ...draft, fieldId }));
    setRainDraft((draft) => ({ ...draft, fieldId }));
    setFertilizerDraft((draft) => ({ ...draft, fieldId }));
  }

  function cancelFieldDraft() {
    setIsCreatingField(false);
    setFieldFormError('');
    setSelectedFieldId(activeFields[0]?.id);
  }

  function saveHarvest() {
    if (!harvestDraft.fieldId) return;
    const baleCount = Number(harvestDraft.baleCount || 0);
    const avgBaleWeightLb = Number(harvestDraft.avgBaleWeightLb || 0);
    const totalTons =
      Number(harvestDraft.totalTons || 0) || (baleCount * avgBaleWeightLb) / 2000;
    const now = new Date().toISOString();
    const record: Harvest = {
      id: createId('harvest'),
      fieldId: harvestDraft.fieldId,
      mowDate: harvestDraft.mowDate,
      baleDate: harvestDraft.baleDate,
      baleCount,
      avgBaleWeightLb,
      totalTons,
      notes: harvestDraft.notes,
      createdAt: now,
      updatedAt: now,
    };
    const next = { ...data, harvests: [record, ...data.harvests] };
    commit(next);
    void pushRecord('Harvests', record);
    setHarvestDraft((draft) => ({
      ...draft,
      baleCount: '',
      totalTons: '',
      notes: '',
    }));
  }

  function saveRain() {
    if (!rainDraft.inches) return;
    if (!activeFields.length) return;

    const now = new Date().toISOString();
    const fieldIds = rainDraft.fieldId === ALL_FIELDS_VALUE
      ? activeFields.map((field) => field.id)
      : [rainDraft.fieldId];
    if (!fieldIds.every(Boolean)) return;
    const records: RainLog[] = fieldIds.map((fieldId) => ({
      id: createId('rain'),
      fieldId,
      date: rainDraft.date,
      inches: Number(rainDraft.inches),
      source: rainDraft.source,
      notes: rainDraft.notes,
      createdAt: now,
      updatedAt: now,
    }));
    const next = { ...data, rainLogs: [...records, ...data.rainLogs] };
    commit(next);
    records.forEach((record) => {
      void pushRecord('Rain', record);
    });
    setRainDraft((draft) => ({ ...draft, inches: '', notes: '' }));
  }

  function saveFertilizer() {
    if (!fertilizerDraft.fieldId) return;
    const now = new Date().toISOString();
    const record: FertilizerLog = {
      id: createId('fertilizer'),
      fieldId: fertilizerDraft.fieldId,
      date: fertilizerDraft.date,
      product: fertilizerDraft.product,
      rate: fertilizerDraft.rate,
      cost: Number(fertilizerDraft.cost || 0),
      notes: fertilizerDraft.notes,
      createdAt: now,
      updatedAt: now,
    };
    const next = { ...data, fertilizerLogs: [record, ...data.fertilizerLogs] };
    commit(next);
    void pushRecord('Fertilizer', record);
    setFertilizerDraft((draft) => ({ ...draft, product: '', rate: '', cost: '', notes: '' }));
  }

  function removeHarvest(id: string) {
    const next = { ...data, harvests: data.harvests.filter((item) => item.id !== id) };
    commit(next);
    void deleteRecord('Harvests', id);
  }

  function removeRain(id: string) {
    const next = { ...data, rainLogs: data.rainLogs.filter((item) => item.id !== id) };
    commit(next);
    void deleteRecord('Rain', id);
  }

  function removeFertilizer(id: string) {
    const next = {
      ...data,
      fertilizerLogs: data.fertilizerLogs.filter((item) => item.id !== id),
    };
    commit(next);
    void deleteRecord('Fertilizer', id);
  }

  function saveSettings() {
    const next = {
      ...data,
      settings: {
        ...settingsDraft,
        defaultLatitude: settingsDraft.defaultLatitude
          ? Number(settingsDraft.defaultLatitude)
          : undefined,
        defaultLongitude: settingsDraft.defaultLongitude
          ? Number(settingsDraft.defaultLongitude)
          : undefined,
      },
    };
    commit(next);
    setSync({ status: getSheetConfig(next.settings) ? 'online' : 'local', message: 'Settings saved' });
  }

  function hardReset() {
    if (!window.confirm('Reset local app data?')) return;
    const next = resetFarmData();
    setData(next);
    setSettingsDraft(next.settings);
    setSelectedFieldId(next.fields[0]?.id);
  }

  function bestWindowForField(fieldId: string) {
    return weatherByField[fieldId]?.windows?.[0];
  }

  function fieldName(fieldId: string) {
    return data.fields.find((field) => field.id === fieldId)?.name ?? 'Unknown field';
  }

  function retryFieldWeather(fieldId: string) {
    Array.from(weatherRequestsRef.current)
      .filter((key) => key.startsWith(`${fieldId}:`))
      .forEach((key) => weatherRequestsRef.current.delete(key));
    setWeatherByField((current) => {
      const next = { ...current };
      delete next[fieldId];
      return next;
    });
    setWeatherLoadByField((current) => {
      const next = { ...current };
      delete next[fieldId];
      return next;
    });
    setWeatherRetryNonce((value) => value + 1);
  }

  return (
    <div className="app-shell">
      <main className="main">
        <header className="topbar">
          <div>
            <div className="topbar-kicker">
              <span className="brand-inline">
                <span className="brand-mark">
                  <Leaf size={20} />
                </span>
                <span>{data.settings.farmName || 'Hayfield Log'}</span>
              </span>
              <span className="eyebrow">{new Intl.DateTimeFormat(undefined, { dateStyle: 'full' }).format(new Date())}</span>
            </div>
            <h1>Farm Console</h1>
          </div>
          <SyncBadge status={sync.status} message={sync.message} />
        </header>

        {renderMain()}
      </main>
    </div>
  );

  function renderMain() {
    const currentField = selectedField;
    const currentWeatherPoint = currentField ? getFieldWeatherPoint(currentField) : undefined;
    const currentWeatherKey =
      currentField && currentWeatherPoint ? weatherPointKey(currentField.id, currentWeatherPoint) : undefined;
    const currentWeatherLoad = currentField ? weatherLoadByField[currentField.id] : undefined;
    const currentWeather =
      currentField &&
      currentWeatherKey &&
      currentWeatherLoad?.status === 'ready' &&
      currentWeatherLoad.pointKey === currentWeatherKey
        ? weatherByField[currentField.id]
        : undefined;
    const currentStats = currentField ? getFieldStats(currentField, data) : undefined;
    const currentRainLogs = currentField ? getFieldRain(currentField.id, data.rainLogs).slice(0, 5) : [];
    const currentHarvests = currentField
      ? data.harvests.filter((harvest) => harvest.fieldId === currentField.id).slice(0, 5)
      : [];
    const bestWindow = currentWeather?.windows?.[0];

    return (
      <section className="main-console">
        <section className="console-map-grid">
          <div className="map-panel">
            <FieldMap
              fields={mapFields}
              selectedFieldId={currentField?.id}
              onSelectField={(fieldId) => {
                if (isCreatingField && fieldId === fieldDraft.id) {
                  setSelectedFieldId(fieldId);
                } else {
                  selectSavedField(fieldId);
                }
                setMainTab('planner');
              }}
              onBoundaryChange={updateFieldBoundary}
            />
          </div>

          <aside className="panel field-editor">
            <PanelHeader
              icon={Map}
              title="Fields"
              actionLabel={isCreatingField ? 'Cancel draft' : 'Add field'}
              onAction={isCreatingField ? cancelFieldDraft : startFieldDraft}
            />

            <div className="field-list">
              {activeFields.map((field) => (
                <button
                  type="button"
                  key={field.id}
                  className={currentField?.id === field.id ? 'field-pill active' : 'field-pill'}
                  onClick={() => {
                    selectSavedField(field.id);
                    setMainTab('planner');
                  }}
                >
                  <span className="color-dot" style={{ background: field.color }} />
                  <span>{field.name}</span>
                  <small>{formatNumber(getCalculatedFieldAcres(field), 2)} ac</small>
                </button>
              ))}
            </div>

            <div className="form-grid">
              <label>
                Field name
                <input
                  value={fieldDraft.name}
                  required
                  aria-invalid={Boolean(fieldFormError)}
                  onChange={(event) => {
                    setFieldDraft({ ...fieldDraft, name: event.target.value });
                    if (fieldFormError) setFieldFormError('');
                  }}
                />
              </label>
              <div className="acre-readout" aria-live="polite">
                <span>Calculated acres</span>
                <strong>{formatNumber(getCalculatedFieldAcres(fieldDraft), 2)}</strong>
                <small>
                  {fieldDraft.boundary.length >= 3
                    ? `${fieldDraft.boundary.length} boundary points${fieldDraft.holes?.length ? `, ${fieldDraft.holes.length} exclusions` : ''}`
                    : 'Boundary needed'}
                </small>
              </div>
              <label>
                Forage
                <input value={fieldDraft.forageType} onChange={(event) => setFieldDraft({ ...fieldDraft, forageType: event.target.value })} />
              </label>
              <label>
                Target tons/ac
                <input type="number" min="0" step="0.1" value={fieldDraft.targetYieldTonsPerAcre} onChange={(event) => setFieldDraft({ ...fieldDraft, targetYieldTonsPerAcre: Number(event.target.value) })} />
              </label>
              <label>
                Fertility interval
                <input type="number" min="1" step="1" value={fieldDraft.fertilizerIntervalDays} onChange={(event) => setFieldDraft({ ...fieldDraft, fertilizerIntervalDays: Number(event.target.value) })} />
              </label>
              <label className="wide">
                Notes
                <textarea value={fieldDraft.notes} onChange={(event) => setFieldDraft({ ...fieldDraft, notes: event.target.value })} />
              </label>
            </div>
            {fieldFormError && <p className="form-error">{fieldFormError}</p>}

            <div className="swatches" aria-label="Field colors">
              {fieldColors.map((color) => (
                <button
                  key={color}
                  type="button"
                  className={fieldDraft.color === color ? 'swatch active' : 'swatch'}
                  style={{ background: color }}
                  title={color}
                  onClick={() => setFieldDraft({ ...fieldDraft, color })}
                />
              ))}
            </div>

            <div className="action-row">
              <button type="button" className="primary-button" onClick={() => upsertField(fieldDraft)}>
                {isCreatingField ? <Plus size={18} /> : <Save size={18} />}
                {isCreatingField ? 'Create field' : 'Save field'}
              </button>
              {currentField && !isCreatingField && (
                <button type="button" className="ghost-button danger" onClick={() => archiveField(currentField)}>
                  <Trash2 size={18} />
                  Archive
                </button>
              )}
            </div>
          </aside>
        </section>

        <section className="tabbed-console">
          <div className="main-tabs" role="tablist" aria-label="Field console sections">
            <button type="button" role="tab" aria-selected={mainTab === 'rain'} className={mainTab === 'rain' ? 'active' : ''} onClick={() => setMainTab('rain')}>
              <Droplets size={17} />
              Rain
            </button>
            <button type="button" role="tab" aria-selected={mainTab === 'harvest'} className={mainTab === 'harvest' ? 'active' : ''} onClick={() => setMainTab('harvest')}>
              <Scissors size={17} />
              Harvest
            </button>
            <button type="button" role="tab" aria-selected={mainTab === 'planner'} className={mainTab === 'planner' ? 'active' : ''} onClick={() => setMainTab('planner')}>
              <Beaker size={17} />
              Planner
            </button>
          </div>

          {mainTab === 'planner' && (
            <div className="selected-field-grid tab-panel" role="tabpanel">
              <section className="panel selected-field-panel">
                <PanelHeader icon={CloudSun} title={currentField ? `${currentField.name} Mowing Planner` : 'Mowing Planner'} />
                {currentField ? (
                  <div className="field-planner-brief">
                    {bestWindow ? (
                      <WindowRow field={currentField} window={bestWindow} compact />
                    ) : currentWeatherLoad?.status === 'error' && currentWeatherLoad.pointKey === currentWeatherKey ? (
                      <div className="inline-alert">
                        <AlertCircle size={16} />
                        <span>Weather unavailable</span>
                        <button type="button" onClick={() => retryFieldWeather(currentField.id)}>
                          Retry
                        </button>
                      </div>
                    ) : (
                      <span className="muted">{currentWeatherPoint ? 'Weather loading' : 'Draw boundary for mow windows'}</span>
                    )}
                    {currentWeather?.windows?.length ? (
                      <div className="planner-grid compact-planner-grid">
                        {currentWeather.windows.map((window) => (
                          <WindowRow key={window.startDate} field={currentField} window={window} compact />
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <EmptyState icon={Map} title="Select or add a field" />
                )}
              </section>

              <section className="panel selected-field-panel">
                <PanelHeader icon={Beaker} title={currentField ? `${currentField.name} Fertilizer Planner` : 'Fertilizer Planner'} />
                {currentField && currentStats ? (
                  <div className="field-planner-brief">
                    <dl className="mini-stats">
                      <div>
                        <dt>Avg yield</dt>
                        <dd>{formatNumber(currentStats.averageTonsPerAcre, 2)} tons/ac</dd>
                      </div>
                      <div>
                        <dt>Rain 7 days</dt>
                        <dd>{formatNumber(currentStats.latestRain7, 2)} in logged</dd>
                      </div>
                      <div>
                        <dt>Fertility</dt>
                        <dd>{currentStats.fertilizerDue ? 'Review rates' : 'On schedule'}</dd>
                      </div>
                      <div>
                        <dt>Last cut removal</dt>
                        <dd>{formatNumber(currentStats.removalEstimate.nitrogenLb, 0)} N / {formatNumber(currentStats.removalEstimate.potashLb, 0)} K lb</dd>
                      </div>
                    </dl>
                    <p className="tiny-note">Use soil-test rates before spreading.</p>
                  </div>
                ) : (
                  <EmptyState icon={Map} title="Select or add a field" />
                )}
              </section>
            </div>
          )}

          {mainTab === 'rain' && (
            <div className="rain-tab tab-panel" role="tabpanel">
              <section className="panel weather-panel">
                <PanelHeader icon={CloudSun} title={currentField ? `${currentField.name} Weather` : 'Field Weather'} />
                {currentField ? (
                  currentWeather ? (
                    <div className="weather-split">
                      <WeatherList title="Last 5 days" days={pastWeatherDays(currentWeather)} mode="past" />
                      <WeatherList title="Next 7 days" days={forecastWeatherDays(currentWeather)} mode="forecast" />
                    </div>
                  ) : currentWeatherLoad?.status === 'error' && currentWeatherLoad.pointKey === currentWeatherKey ? (
                    <EmptyState
                      icon={AlertCircle}
                      title={weatherErrorMessage(currentWeatherLoad.message)}
                      actionLabel="Retry weather"
                      onAction={() => retryFieldWeather(currentField.id)}
                    />
                  ) : currentWeatherPoint ? (
                    <EmptyState icon={CloudSun} title="Weather loading" />
                  ) : (
                    <EmptyState icon={Map} title="Draw this field to load weather" />
                  )
                ) : (
                  <EmptyState icon={Map} title="Select or add a field" />
                )}
              </section>

              <section className="panel">
                <PanelHeader icon={CloudRain} title="Log Rain" />
                <div className="form-grid compact">
                  <FieldSelect fields={activeFields} value={rainDraft.fieldId} onChange={(fieldId) => setRainDraft({ ...rainDraft, fieldId })} includeAllOption />
                  <label>
                    Date
                    <input type="date" value={rainDraft.date} onChange={(event) => setRainDraft({ ...rainDraft, date: event.target.value })} />
                  </label>
                  <label>
                    Rain amount (in)
                    <input type="number" min="0" step="0.01" placeholder="0.00" value={rainDraft.inches} onChange={(event) => setRainDraft({ ...rainDraft, inches: event.target.value })} />
                  </label>
                  <label>
                    Measurement type
                    <select value={rainDraft.source} onChange={(event) => setRainDraft({ ...rainDraft, source: event.target.value as RainLog['source'] })}>
                      <option value="gauge">Rain gauge</option>
                      <option value="manual">Manual estimate</option>
                      <option value="weather">Weather service</option>
                    </select>
                  </label>
                  <label className="wide">
                    Notes
                    <textarea value={rainDraft.notes} onChange={(event) => setRainDraft({ ...rainDraft, notes: event.target.value })} />
                  </label>
                </div>
                <button type="button" className="primary-button" onClick={saveRain} disabled={!activeFields.length}>
                  <Plus size={18} />
                  {rainDraft.fieldId === ALL_FIELDS_VALUE ? 'Log for all fields' : 'Log rain'}
                </button>
              </section>

              <section className="panel">
                <PanelHeader icon={Droplets} title={currentField ? `${currentField.name} Rain Logs` : 'Rain Logs'} />
                <div className="record-list">
                  {currentRainLogs.length ? (
                    currentRainLogs.map((rain) => (
                      <div className="record-row" key={rain.id}>
                        <div className="record-main">
                          <strong>{fieldName(rain.fieldId)}</strong>
                          <span>{formatDate(rain.date)} - {formatNumber(rain.inches, 2)} in - {rainSourceLabel(rain.source)}</span>
                        </div>
                        <button type="button" className="icon-button" title="Delete rain log" onClick={() => removeRain(rain.id)}>
                          <Trash2 size={17} />
                        </button>
                      </div>
                    ))
                  ) : (
                    <EmptyState icon={CloudRain} title="No rain logged for this field" />
                  )}
                </div>
              </section>
            </div>
          )}

          {mainTab === 'harvest' && (
            <div className="harvest-tab tab-panel" role="tabpanel">
              <section className="panel">
                <PanelHeader icon={Scissors} title="Log Harvest" />
                <div className="form-grid compact">
                  <FieldSelect fields={activeFields} value={harvestDraft.fieldId} onChange={(fieldId) => setHarvestDraft({ ...harvestDraft, fieldId })} />
                  <label>
                    Mow date
                    <input type="date" value={harvestDraft.mowDate} onChange={(event) => setHarvestDraft({ ...harvestDraft, mowDate: event.target.value })} />
                  </label>
                  <label>
                    Bale date
                    <input type="date" value={harvestDraft.baleDate} onChange={(event) => setHarvestDraft({ ...harvestDraft, baleDate: event.target.value })} />
                  </label>
                  <label>
                    Bale count
                    <input type="number" min="0" value={harvestDraft.baleCount} onChange={(event) => setHarvestDraft({ ...harvestDraft, baleCount: event.target.value })} />
                  </label>
                  <label>
                    Avg bale lb
                    <input type="number" min="0" value={harvestDraft.avgBaleWeightLb} onChange={(event) => setHarvestDraft({ ...harvestDraft, avgBaleWeightLb: event.target.value })} />
                  </label>
                  <label>
                    Total tons
                    <input type="number" min="0" step="0.01" value={harvestDraft.totalTons} onChange={(event) => setHarvestDraft({ ...harvestDraft, totalTons: event.target.value })} />
                  </label>
                  <label className="wide">
                    Notes
                    <textarea value={harvestDraft.notes} onChange={(event) => setHarvestDraft({ ...harvestDraft, notes: event.target.value })} />
                  </label>
                </div>
                <button type="button" className="primary-button" onClick={saveHarvest} disabled={!activeFields.length}>
                  <Plus size={18} />
                  Log harvest
                </button>
              </section>

              <section className="panel">
                <PanelHeader icon={Package} title={currentField ? `${currentField.name} Harvest Logs` : 'Harvest Logs'} />
                <div className="record-list">
                  {currentHarvests.length ? (
                    currentHarvests.map((harvest) => (
                      <HarvestRecord key={harvest.id} harvest={harvest} fieldName={fieldName(harvest.fieldId)} onDelete={() => removeHarvest(harvest.id)} />
                    ))
                  ) : (
                    <EmptyState icon={Package} title="No harvests logged for this field" />
                  )}
                </div>
              </section>
            </div>
          )}
        </section>
      </section>
    );
  }

  function renderDashboard() {
    const recentHarvests = data.harvests.slice(0, 4);
    const dueFields = activeFields.filter((field) => getFieldStats(field, data).fertilizerDue);
    const bestWindows = activeFields
      .map((field) => ({ field, window: bestWindowForField(field.id) }))
      .filter((item): item is { field: Field; window: MowWindow } => Boolean(item.window))
      .sort((a, b) => b.window.score - a.window.score);

    return (
      <section className="page-grid">
        <div className="metric-grid">
          <MetricCard icon={Map} label="Active fields" value={summary.fieldCount.toString()} detail={`${formatNumber(summary.acres)} acres`} />
          <MetricCard icon={Package} label="Season yield" value={`${formatNumber(summary.seasonTons)} tons`} detail={`${formatNumber(summary.avgTonsPerAcre)} tons/ac`} />
          <MetricCard icon={Droplets} label="Manual rain" value={`${formatNumber(summary.rain7)} in`} detail="last 7 days" />
          <MetricCard icon={Beaker} label="Fertility flags" value={summary.fertilizerDueCount.toString()} detail="fields to review" />
        </div>

        <div className="two-column">
          <section className="panel">
            <PanelHeader icon={CloudSun} title="Mow Windows" actionLabel="Planner" onAction={() => setMainTab('planner')} />
            <div className="stack">
              {bestWindows.length ? (
                bestWindows.slice(0, 3).map(({ field, window }) => (
                  <WindowRow key={field.id} field={field} window={window} />
                ))
              ) : (
                <EmptyState icon={CloudSun} title="Draw field boundaries to score weather windows" />
              )}
            </div>
          </section>

          <section className="panel">
            <PanelHeader icon={Beaker} title="Fertilizer Watch" actionLabel="Planner" onAction={() => setMainTab('planner')} />
            <div className="stack">
              {dueFields.length ? (
                dueFields.map((field) => {
                  const stats = getFieldStats(field, data);
                  return (
                    <div className="list-row" key={field.id}>
                      <span className="color-dot" style={{ background: field.color }} />
                      <div>
                        <strong>{field.name}</strong>
                        <span>
                          {stats.latestHarvest
                            ? `Last baled ${formatDate(stats.latestHarvest.baleDate)}`
                            : 'No harvest logged'}
                        </span>
                      </div>
                    </div>
                  );
                })
              ) : (
                <EmptyState icon={CircleCheck} title="No fields flagged today" />
              )}
            </div>
          </section>
        </div>

        <section className="panel">
          <PanelHeader icon={ClipboardList} title="Recent Harvests" actionLabel="Add" onAction={() => setMainTab('harvest')} />
          <div className="record-list">
            {recentHarvests.length ? (
              recentHarvests.map((harvest) => (
                <HarvestRecord key={harvest.id} harvest={harvest} fieldName={fieldName(harvest.fieldId)} onDelete={() => removeHarvest(harvest.id)} />
              ))
            ) : (
              <EmptyState icon={Scissors} title="No harvests logged yet" />
            )}
          </div>
        </section>
      </section>
    );
  }

  function renderFields() {
    return (
      <section className="fields-layout">
        <div className="map-panel">
          <FieldMap
            fields={mapFields}
            selectedFieldId={selectedField?.id}
            onSelectField={(fieldId) => {
              if (isCreatingField && fieldId === fieldDraft.id) {
                setSelectedFieldId(fieldId);
              } else {
                selectSavedField(fieldId);
              }
            }}
            onBoundaryChange={updateFieldBoundary}
          />
        </div>

        <aside className="panel field-editor">
          <PanelHeader
            icon={Map}
            title="Fields"
            actionLabel={isCreatingField ? 'Cancel draft' : 'Add field'}
            onAction={isCreatingField ? cancelFieldDraft : startFieldDraft}
          />

          <div className="field-list">
            {activeFields.map((field) => (
              <button
                type="button"
                key={field.id}
                className={selectedField?.id === field.id ? 'field-pill active' : 'field-pill'}
                onClick={() => selectSavedField(field.id)}
              >
                <span className="color-dot" style={{ background: field.color }} />
                <span>{field.name}</span>
                <small>{formatNumber(getCalculatedFieldAcres(field), 2)} ac</small>
              </button>
            ))}
          </div>

          <div className="form-grid">
            <label>
              Field name
              <input
                value={fieldDraft.name}
                required
                aria-invalid={Boolean(fieldFormError)}
                onChange={(event) => {
                  setFieldDraft({ ...fieldDraft, name: event.target.value });
                  if (fieldFormError) setFieldFormError('');
                }}
              />
            </label>
            <div className="acre-readout" aria-live="polite">
              <span>Calculated acres</span>
              <strong>{formatNumber(getCalculatedFieldAcres(fieldDraft), 2)}</strong>
              <small>
                {fieldDraft.boundary.length >= 3
                  ? `${fieldDraft.boundary.length} boundary points${fieldDraft.holes?.length ? `, ${fieldDraft.holes.length} exclusions` : ''}`
                  : 'Boundary needed'}
              </small>
            </div>
            <label>
              Forage
              <input value={fieldDraft.forageType} onChange={(event) => setFieldDraft({ ...fieldDraft, forageType: event.target.value })} />
            </label>
            <label>
              Target tons/ac
              <input type="number" min="0" step="0.1" value={fieldDraft.targetYieldTonsPerAcre} onChange={(event) => setFieldDraft({ ...fieldDraft, targetYieldTonsPerAcre: Number(event.target.value) })} />
            </label>
            <label>
              Fertility interval
              <input type="number" min="1" step="1" value={fieldDraft.fertilizerIntervalDays} onChange={(event) => setFieldDraft({ ...fieldDraft, fertilizerIntervalDays: Number(event.target.value) })} />
            </label>
            <label className="wide">
              Notes
              <textarea value={fieldDraft.notes} onChange={(event) => setFieldDraft({ ...fieldDraft, notes: event.target.value })} />
            </label>
          </div>
          {fieldFormError && <p className="form-error">{fieldFormError}</p>}

          <div className="swatches" aria-label="Field colors">
            {fieldColors.map((color) => (
              <button
                key={color}
                type="button"
                className={fieldDraft.color === color ? 'swatch active' : 'swatch'}
                style={{ background: color }}
                title={color}
                onClick={() => setFieldDraft({ ...fieldDraft, color })}
              />
            ))}
          </div>

          <div className="action-row">
            <button type="button" className="primary-button" onClick={() => upsertField(fieldDraft)}>
              {isCreatingField ? <Plus size={18} /> : <Save size={18} />}
              {isCreatingField ? 'Create field' : 'Save field'}
            </button>
            {selectedField && !isCreatingField && (
              <button type="button" className="ghost-button danger" onClick={() => archiveField(selectedField)}>
                <Trash2 size={18} />
                Archive
              </button>
            )}
            {isCreatingField && (
              <button type="button" className="ghost-button" onClick={cancelFieldDraft}>
                Cancel
              </button>
            )}
          </div>
        </aside>
      </section>
    );
  }

  function renderActivity() {
    return (
      <section className="page-grid">
        <section className="panel">
          <PanelHeader icon={Scissors} title="Mow And Bale" />
          <div className="form-grid compact">
            <FieldSelect fields={activeFields} value={harvestDraft.fieldId} onChange={(fieldId) => setHarvestDraft({ ...harvestDraft, fieldId })} />
            <label>
              Mow date
              <input type="date" value={harvestDraft.mowDate} onChange={(event) => setHarvestDraft({ ...harvestDraft, mowDate: event.target.value })} />
            </label>
            <label>
              Bale date
              <input type="date" value={harvestDraft.baleDate} onChange={(event) => setHarvestDraft({ ...harvestDraft, baleDate: event.target.value })} />
            </label>
            <label>
              Bale count
              <input type="number" min="0" value={harvestDraft.baleCount} onChange={(event) => setHarvestDraft({ ...harvestDraft, baleCount: event.target.value })} />
            </label>
            <label>
              Avg bale lb
              <input type="number" min="0" value={harvestDraft.avgBaleWeightLb} onChange={(event) => setHarvestDraft({ ...harvestDraft, avgBaleWeightLb: event.target.value })} />
            </label>
            <label>
              Total tons
              <input type="number" min="0" step="0.01" value={harvestDraft.totalTons} onChange={(event) => setHarvestDraft({ ...harvestDraft, totalTons: event.target.value })} />
            </label>
            <label className="wide">
              Notes
              <textarea value={harvestDraft.notes} onChange={(event) => setHarvestDraft({ ...harvestDraft, notes: event.target.value })} />
            </label>
          </div>
          <button type="button" className="primary-button" onClick={saveHarvest}>
            <Plus size={18} />
            Log harvest
          </button>
        </section>

        <section className="panel">
          <PanelHeader icon={Package} title="Harvest History" />
          <div className="record-list">
            {data.harvests.length ? (
              data.harvests.map((harvest) => (
                <HarvestRecord key={harvest.id} harvest={harvest} fieldName={fieldName(harvest.fieldId)} onDelete={() => removeHarvest(harvest.id)} />
              ))
            ) : (
              <EmptyState icon={Package} title="No harvests logged yet" />
            )}
          </div>
        </section>
      </section>
    );
  }

  function renderRain() {
    const selectedRainField = activeFields.find((field) => field.id === rainDraft.fieldId) ?? activeFields[0];
    const selectedRainLogs = selectedRainField
      ? getFieldRain(selectedRainField.id, data.rainLogs)
      : [];
    const selectedRain7 = selectedRainField
      ? rainTotalSince(data.rainLogs, selectedRainField.id, 7)
      : 0;
    const selectedRain30 = selectedRainField
      ? rainTotalSince(data.rainLogs, selectedRainField.id, 30)
      : 0;
    const selectedWeatherRain = selectedRainField
      ? observedWeatherRain(weatherByField[selectedRainField.id])
      : undefined;
    const latestRain = selectedRainLogs[0];

    return (
      <section className="page-grid">
        <div className="metric-grid">
          {activeFields.map((field) => {
            const recentRain = rainTotalSince(data.rainLogs, field.id, 7);
            const weatherRain = observedWeatherRain(weatherByField[field.id]);
            return (
              <MetricCard
                key={field.id}
                icon={Droplets}
                label={field.name}
                value={`${formatNumber(recentRain, 2)} in`}
                detail={weatherRain !== undefined ? `${formatNumber(weatherRain, 2)} in modeled` : 'last 7 days'}
              />
            );
          })}
        </div>

        <div className="two-column">
          <section className="panel">
            <PanelHeader icon={CloudRain} title="Log Rain" />
            <div className="form-grid compact">
              <FieldSelect fields={activeFields} value={rainDraft.fieldId} onChange={(fieldId) => setRainDraft({ ...rainDraft, fieldId })} />
              <label>
                Date
                <input type="date" value={rainDraft.date} onChange={(event) => setRainDraft({ ...rainDraft, date: event.target.value })} />
              </label>
              <label>
                Rain amount (in)
                <input type="number" min="0" step="0.01" placeholder="0.00" value={rainDraft.inches} onChange={(event) => setRainDraft({ ...rainDraft, inches: event.target.value })} />
              </label>
              <label>
                Measurement type
                <select value={rainDraft.source} onChange={(event) => setRainDraft({ ...rainDraft, source: event.target.value as RainLog['source'] })}>
                  <option value="gauge">Rain gauge</option>
                  <option value="manual">Manual estimate</option>
                  <option value="weather">Weather service</option>
                </select>
              </label>
              <label className="wide">
                Notes
                <textarea value={rainDraft.notes} onChange={(event) => setRainDraft({ ...rainDraft, notes: event.target.value })} />
              </label>
            </div>
            <button type="button" className="primary-button" onClick={saveRain} disabled={!activeFields.length}>
              <Plus size={18} />
              Log rain
            </button>
          </section>

          <section className="panel">
            <PanelHeader icon={Droplets} title={selectedRainField?.name ?? 'Rain Summary'} />
            {selectedRainField ? (
              <div className="rain-summary-grid">
                <div>
                  <span>7 days</span>
                  <strong>{formatNumber(selectedRain7, 2)} in</strong>
                </div>
                <div>
                  <span>30 days</span>
                  <strong>{formatNumber(selectedRain30, 2)} in</strong>
                </div>
                <div>
                  <span>Modeled</span>
                  <strong>{selectedWeatherRain !== undefined ? `${formatNumber(selectedWeatherRain, 2)} in` : 'No data'}</strong>
                </div>
                <div>
                  <span>Latest</span>
                  <strong>{latestRain ? `${formatNumber(latestRain.inches, 2)} in` : 'None'}</strong>
                  <small>{latestRain ? formatDate(latestRain.date) : 'No entries'}</small>
                </div>
              </div>
            ) : (
              <EmptyState icon={CloudRain} title="Add a field before logging rain" />
            )}
          </section>
        </div>

        <section className="panel">
          <PanelHeader icon={Droplets} title="Rain History" />
          <div className="record-list">
            {selectedRainLogs.length ? (
              selectedRainLogs.map((rain) => (
                <div className="record-row" key={rain.id}>
                  <div className="record-main">
                    <strong>{fieldName(rain.fieldId)}</strong>
                    <span>{formatDate(rain.date)} - {formatNumber(rain.inches, 2)} in - {rainSourceLabel(rain.source)}</span>
                  </div>
                  <button type="button" className="icon-button" title="Delete rain log" onClick={() => removeRain(rain.id)}>
                    <Trash2 size={17} />
                  </button>
                </div>
              ))
            ) : (
              <EmptyState icon={CloudRain} title="No rain logged for this field" />
            )}
          </div>
        </section>
      </section>
    );
  }

  function renderPlanner() {
    return (
      <section className="page-grid">
        <section className="panel">
          <PanelHeader icon={CloudSun} title="Mowing Planner" />
          <div className="planner-grid">
            {activeFields.map((field) => {
              const weather = weatherByField[field.id];
              const window = weather?.windows?.[0];
              return (
                <div className="planner-card" key={field.id}>
                  <div className="planner-card-head">
                    <span className="color-dot" style={{ background: field.color }} />
                    <strong>{field.name}</strong>
                  </div>
                  {window ? (
                    <WindowRow field={field} window={window} compact />
                  ) : getFieldWeatherPoint(field) ? (
                    <span className="muted">Weather loading</span>
                  ) : (
                    <span className="muted">Draw boundary</span>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        <section className="panel">
          <PanelHeader icon={Beaker} title="Fertilizer Planner" />
          <div className="planner-grid">
            {activeFields.map((field) => {
              const stats = getFieldStats(field, data);
              return (
                <div className={stats.fertilizerDue ? 'planner-card warn' : 'planner-card'} key={field.id}>
                  <div className="planner-card-head">
                    <span className="color-dot" style={{ background: field.color }} />
                    <strong>{field.name}</strong>
                  </div>
                  <dl className="mini-stats">
                    <div>
                      <dt>Avg yield</dt>
                      <dd>{formatNumber(stats.averageTonsPerAcre)} tons/ac</dd>
                    </div>
                    <div>
                      <dt>Last cut removal</dt>
                      <dd>{formatNumber(stats.removalEstimate.nitrogenLb, 0)} N / {formatNumber(stats.removalEstimate.potashLb, 0)} K lb</dd>
                    </div>
                    <div>
                      <dt>Status</dt>
                      <dd>{stats.fertilizerDue ? 'Review rates' : 'On schedule'}</dd>
                    </div>
                  </dl>
                  <p className="tiny-note">Use soil-test rates before spreading.</p>
                </div>
              );
            })}
          </div>
        </section>

        <section className="panel">
          <PanelHeader icon={Beaker} title="Fertilizer Log" />
          <div className="form-grid compact">
            <FieldSelect fields={activeFields} value={fertilizerDraft.fieldId} onChange={(fieldId) => setFertilizerDraft({ ...fertilizerDraft, fieldId })} />
            <label>
              Date
              <input type="date" value={fertilizerDraft.date} onChange={(event) => setFertilizerDraft({ ...fertilizerDraft, date: event.target.value })} />
            </label>
            <label>
              Product
              <input value={fertilizerDraft.product} onChange={(event) => setFertilizerDraft({ ...fertilizerDraft, product: event.target.value })} />
            </label>
            <label>
              Rate
              <input value={fertilizerDraft.rate} onChange={(event) => setFertilizerDraft({ ...fertilizerDraft, rate: event.target.value })} />
            </label>
            <label>
              Cost
              <input type="number" min="0" step="0.01" value={fertilizerDraft.cost} onChange={(event) => setFertilizerDraft({ ...fertilizerDraft, cost: event.target.value })} />
            </label>
            <label className="wide">
              Notes
              <textarea value={fertilizerDraft.notes} onChange={(event) => setFertilizerDraft({ ...fertilizerDraft, notes: event.target.value })} />
            </label>
          </div>
          <button type="button" className="primary-button" onClick={saveFertilizer}>
            <Plus size={18} />
            Log fertilizer
          </button>
          <div className="record-list top-gap">
            {data.fertilizerLogs.map((log) => (
              <div className="record-row" key={log.id}>
                <div className="record-main">
                  <strong>{fieldName(log.fieldId)}</strong>
                  <span>{formatDate(log.date)} - {log.product || 'Product'} - {log.rate || 'Rate'}</span>
                </div>
                <button type="button" className="icon-button" title="Delete fertilizer log" onClick={() => removeFertilizer(log.id)}>
                  <Trash2 size={17} />
                </button>
              </div>
            ))}
          </div>
        </section>
      </section>
    );
  }

  function renderSettings() {
    return (
      <section className="page-grid">
        <section className="panel">
          <PanelHeader icon={Settings} title="Farm Settings" />
          <div className="form-grid">
            <label className="wide">
              Farm name
              <input value={settingsDraft.farmName} onChange={(event) => setSettingsDraft({ ...settingsDraft, farmName: event.target.value })} />
            </label>
            <label className="wide">
              Sheet web app URL
              <input value={settingsDraft.sheetWebAppUrl} onChange={(event) => setSettingsDraft({ ...settingsDraft, sheetWebAppUrl: event.target.value })} />
            </label>
            <label className="wide">
              Sheet API token
              <input value={settingsDraft.sheetApiToken} onChange={(event) => setSettingsDraft({ ...settingsDraft, sheetApiToken: event.target.value })} />
            </label>
          </div>
          <div className="action-row">
            <button type="button" className="primary-button" onClick={saveSettings}>
              <Save size={18} />
              Save settings
            </button>
            <button type="button" className="ghost-button" onClick={() => void syncFromSheet()} disabled={!sheetConfig}>
              <RefreshCcw size={18} />
              Sync now
            </button>
          </div>
        </section>

        <section className="panel">
          <PanelHeader icon={AlertCircle} title="Operations" />
          <div className="settings-list">
            <div>
              <strong>Sheet status</strong>
              <span>{sheetConfig ? 'Configured' : 'Not configured'}</span>
            </div>
            <div>
              <strong>Weather</strong>
              <span>Open-Meteo, no API key</span>
            </div>
            <div>
              <strong>Storage</strong>
              <span>Local browser plus optional Sheet sync</span>
            </div>
          </div>
          <button type="button" className="ghost-button danger" onClick={hardReset}>
            <Trash2 size={18} />
            Reset local data
          </button>
        </section>
      </section>
    );
  }
}

function observedWeatherRain(weather?: FieldWeather) {
  if (!weather) return undefined;
  const today = todayISO();
  return weather.days
    .filter((day) => day.date <= today)
    .slice(-7)
    .reduce((sum, day) => sum + day.precipitationInches, 0);
}

function rainSourceLabel(source: RainLog['source']) {
  return {
    gauge: 'Rain gauge',
    manual: 'Manual estimate',
    weather: 'Weather service',
  }[source];
}

function weatherErrorMessage(message?: string) {
  if (message?.toLowerCase().includes('timed out')) {
    return 'Weather service timed out';
  }
  return 'Weather unavailable';
}

function pastWeatherDays(weather: FieldWeather) {
  const today = todayISO();
  return weather.days.filter((day) => day.date < today).slice(-5);
}

function forecastWeatherDays(weather: FieldWeather) {
  const today = todayISO();
  return weather.days.filter((day) => day.date >= today).slice(0, 7);
}

function WeatherList({
  title,
  days,
  mode,
}: {
  title: string;
  days: WeatherDay[];
  mode: 'past' | 'forecast';
}) {
  return (
    <div className="weather-list">
      <h3>{title}</h3>
      <div>
        {days.length ? (
          days.map((day) => <WeatherDayRow key={`${mode}-${day.date}`} day={day} mode={mode} />)
        ) : (
          <span className="muted">No weather data</span>
        )}
      </div>
    </div>
  );
}

function WeatherDayRow({ day, mode }: { day: WeatherDay; mode: 'past' | 'forecast' }) {
  return (
    <div className="weather-day-row">
      <div>
        <strong>{formatDate(day.date)}</strong>
        <span>{formatNumber(day.lowF, 0)} / {formatNumber(day.highF, 0)} F</span>
      </div>
      <div>
        <strong>{formatNumber(day.precipitationInches, 2)} in</strong>
        <span>{mode === 'forecast' ? `${formatNumber(day.precipitationProbability, 0)}% rain` : `${formatNumber(day.windMph, 0)} mph wind`}</span>
      </div>
    </div>
  );
}

function SyncBadge({ status, message }: { status: SyncStatus; message: string }) {
  const Icon = status === 'online' || status === 'syncing' ? Wifi : status === 'error' ? AlertCircle : WifiOff;
  return (
    <div className={`sync-badge ${status}`}>
      <Icon size={17} />
      <span>{message}</span>
    </div>
  );
}

function MetricCard({
  icon: Icon,
  label,
  value,
  detail,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <article className="metric-card">
      <div className="metric-icon">
        <Icon size={20} />
      </div>
      <div>
        <span>{label}</span>
        <strong>{value}</strong>
        <small>{detail}</small>
      </div>
    </article>
  );
}

function PanelHeader({
  icon: Icon,
  title,
  actionLabel,
  onAction,
}: {
  icon: LucideIcon;
  title: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="panel-header">
      <h2>
        <Icon size={19} />
        {title}
      </h2>
      {actionLabel && onAction && (
        <button type="button" className="text-button" onClick={onAction}>
          {actionLabel}
        </button>
      )}
    </div>
  );
}

function EmptyState({
  icon: Icon,
  title,
  actionLabel,
  onAction,
}: {
  icon: LucideIcon;
  title: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="empty-state">
      <Icon size={22} />
      <span>{title}</span>
      {actionLabel && onAction && (
        <button type="button" className="text-button" onClick={onAction}>
          {actionLabel}
        </button>
      )}
    </div>
  );
}

function FieldSelect({
  fields,
  value,
  onChange,
  disabled = false,
  includeAllOption = false,
}: {
  fields: Field[];
  value: string;
  onChange: (fieldId: string) => void;
  disabled?: boolean;
  includeAllOption?: boolean;
}) {
  return (
    <label>
      Field
      <select value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled}>
        {includeAllOption && (
          <option value={ALL_FIELDS_VALUE}>
            All fields
          </option>
        )}
        {fields.map((field) => (
          <option key={field.id} value={field.id}>
            {field.name}
          </option>
        ))}
      </select>
    </label>
  );
}

function HarvestRecord({
  harvest,
  fieldName,
  onDelete,
}: {
  harvest: Harvest;
  fieldName: string;
  onDelete: () => void;
}) {
  return (
    <div className="record-row">
      <div className="record-main">
        <strong>{fieldName}</strong>
        <span>
          {formatDate(harvest.mowDate)} mow - {formatDate(harvest.baleDate)} bale
        </span>
      </div>
      <div className="record-stat">
        <strong>{formatNumber(harvestTons(harvest))}</strong>
        <span>tons</span>
      </div>
      <button type="button" className="icon-button" title="Delete harvest" onClick={onDelete}>
        <Trash2 size={17} />
      </button>
    </div>
  );
}

function WindowRow({
  field,
  window,
  compact = false,
}: {
  field: Field;
  window: MowWindow;
  compact?: boolean;
}) {
  return (
    <div className={compact ? 'window-row compact' : 'window-row'}>
      <div className="record-main">
        <strong>{compact ? formatDate(window.startDate) : field.name}</strong>
        <span>
          {compact ? window.label : `${formatDate(window.startDate)} - ${window.label}`}
        </span>
      </div>
      <div className="window-score">
        <strong>{window.score}</strong>
        <span>{formatNumber(window.threeDayRain, 2)} in</span>
      </div>
    </div>
  );
}

export default App;
