import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ErrorInfo, type FormEvent, type ReactNode } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Beaker,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleGauge,
  ClipboardList,
  Cloud,
  CloudRain,
  CloudSun,
  Droplets,
  HardDrive,
  Home,
  Leaf,
  ListTodo,
  Map,
  MapPin,
  MoreHorizontal,
  Pencil,
  Plus,
  Ruler,
  Save,
  Scissors,
  Sprout,
  Trash2,
  TrendingUp,
  Wind,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  calculateBoundaryCenter,
  calculatePolygonAcres,
  formatDate,
  formatNumber,
  getCalculatedFieldAcres,
  getFarmSummary,
  getFieldRain,
  getFieldStats,
  getFieldWeatherPoint,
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
import { createId, loadFarmData, saveFarmData } from './lib/storage';
import { fetchFieldsWeather, type FieldWeather, type MowWindow, type WeatherDay } from './lib/weather';
import type { FieldMapViewport } from './components/FieldMap';
import type { FarmData, FarmTask, FertilizerLog, Field, Harvest, LatLngPoint, RainLog, SheetName } from './types';

const FieldMap = lazy(() => import('./components/FieldMap').then((module) => ({ default: module.FieldMap })));

type AppScreen = 'home' | 'fields' | 'weather' | 'activity';
type LogType = 'rain' | 'harvest' | 'fertilizer' | 'task';
type ActivityFilter = 'all' | LogType;
type SyncStatus = 'local' | 'syncing' | 'online' | 'error';
type FieldWizard = { mode: 'create' | 'edit'; step: 1 | 2; manualAcres: boolean };
type WeatherLoadState = {
  status: 'loading' | 'ready' | 'error';
  pointKey: string;
  message?: string;
};
type ToastState = {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
};
type ActivityEntry = {
  id: string;
  type: LogType;
  fieldId?: string;
  date: string;
  title: string;
  detail: string;
};

type StoredFieldSession = {
  field: Field;
  wizard: FieldWizard;
  previousFieldId?: string;
};

const ALL_FIELDS_VALUE = '__all_fields__';
const FIELD_DRAFT_KEY = 'hayfield-log:field-draft:v1';
const fieldColors = ['#39734f', '#4d7d91', '#b37b28', '#885f45', '#75558e', '#a64f45'];
const navItems: Array<{ id: AppScreen; label: string; icon: LucideIcon }> = [
  { id: 'home', label: 'Today', icon: Home },
  { id: 'fields', label: 'Fields', icon: Map },
  { id: 'weather', label: 'Weather', icon: CloudSun },
  { id: 'activity', label: 'Activity', icon: ClipboardList },
];
const screenMeta: Record<AppScreen, { title: string; eyebrow: string }> = {
  home: { title: 'Today', eyebrow: 'Your farm at a glance' },
  fields: { title: 'Fields', eyebrow: 'Boundaries and field details' },
  weather: { title: 'Weather', eyebrow: 'Forecast and drying conditions' },
  activity: { title: 'Activity', eyebrow: 'Rain, harvest, fertility, and tasks' },
};

function appScreenFromHash(): AppScreen | undefined {
  if (typeof window === 'undefined') return undefined;
  const hash = window.location.hash.replace('#', '');
  if (hash === 'dashboard') return 'home';
  if (hash === 'planner') return 'activity';
  return navItems.some((item) => item.id === hash) ? (hash as AppScreen) : undefined;
}

function makeFieldDraft(index = 0): Field {
  const now = new Date().toISOString();
  return {
    id: createId('field'),
    name: '',
    acres: 0,
    color: fieldColors[index % fieldColors.length],
    boundary: [],
    holes: [],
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

function loadFieldDraftSession(): StoredFieldSession | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(FIELD_DRAFT_KEY);
    if (!raw) return null;
    const session = JSON.parse(raw) as Partial<StoredFieldSession>;
    const field = session.field as Partial<Field> | undefined;
    const wizard = session.wizard as Partial<FieldWizard> | undefined;
    const validPoint = (point: unknown): point is LatLngPoint => {
      if (!point || typeof point !== 'object') return false;
      const candidate = point as Partial<LatLngPoint>;
      return Number.isFinite(candidate.lat) && Number.isFinite(candidate.lng);
    };
    if (
      !field ||
      typeof field.id !== 'string' ||
      !Array.isArray(field.boundary) ||
      !field.boundary.every(validPoint) ||
      !wizard ||
      (wizard.mode !== 'create' && wizard.mode !== 'edit') ||
      (wizard.step !== 1 && wizard.step !== 2)
    ) {
      window.localStorage.removeItem(FIELD_DRAFT_KEY);
      return null;
    }
    const fallback = makeFieldDraft();
    return {
      field: {
        ...fallback,
        ...field,
        id: field.id,
        name: typeof field.name === 'string' ? field.name : '',
        acres: Number.isFinite(Number(field.acres)) ? Number(field.acres) : 0,
        color: typeof field.color === 'string' ? field.color : fallback.color,
        boundary: field.boundary,
        holes: Array.isArray(field.holes)
          ? field.holes.filter((hole): hole is LatLngPoint[] => Array.isArray(hole) && hole.every(validPoint))
          : [],
        fertilizerIntervalDays: Number.isFinite(Number(field.fertilizerIntervalDays))
          ? Number(field.fertilizerIntervalDays)
          : 50,
        active: field.active !== false,
        notes: typeof field.notes === 'string' ? field.notes : '',
        createdAt: typeof field.createdAt === 'string' ? field.createdAt : fallback.createdAt,
        updatedAt: typeof field.updatedAt === 'string' ? field.updatedAt : fallback.updatedAt,
      },
      wizard: {
        mode: wizard.mode,
        step: wizard.step,
        manualAcres: Boolean(wizard.manualAcres),
      },
      previousFieldId: typeof session.previousFieldId === 'string' ? session.previousFieldId : undefined,
    };
  } catch {
    window.localStorage.removeItem(FIELD_DRAFT_KEY);
    return null;
  }
}

function useFocusTrap<T extends HTMLElement>(active: boolean) {
  const containerRef = useRef<T | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!active || !container) return;
    const root = container;

    const returnTarget = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const background = ['#main-content', '.sidebar', '.mobile-nav']
      .map((selector) => document.querySelector<HTMLElement>(selector))
      .filter((element): element is HTMLElement => Boolean(element) && !element!.contains(root));
    const previousInert = background.map((element) => element.inert);
    background.forEach((element) => { element.inert = true; });

    const focusableSelector = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [href], [tabindex]:not([tabindex="-1"])';
    const focusFirst = window.requestAnimationFrame(() => {
      if (!root.contains(document.activeElement)) {
        root.querySelector<HTMLElement>('[autofocus]')?.focus();
        if (!root.contains(document.activeElement)) {
          root.querySelector<HTMLElement>(focusableSelector)?.focus();
        }
      }
    });

    function keepFocusInside(event: KeyboardEvent) {
      if (event.key !== 'Tab') return;
      const focusable = Array.from(root.querySelectorAll<HTMLElement>(focusableSelector))
        .filter((element) => !element.hasAttribute('disabled') && element.getAttribute('aria-hidden') !== 'true');
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('keydown', keepFocusInside);
    return () => {
      window.cancelAnimationFrame(focusFirst);
      document.removeEventListener('keydown', keepFocusInside);
      background.forEach((element, index) => { element.inert = previousInert[index]; });
      window.requestAnimationFrame(() => returnTarget?.focus());
    };
  }, [active]);

  return containerRef;
}

function App() {
  const initialFieldSessionRef = useRef<StoredFieldSession | null>(loadFieldDraftSession());
  const [data, setData] = useState<FarmData>(() => loadFarmData());
  const dataRef = useRef(data);
  const [appScreen, setAppScreenState] = useState<AppScreen>(() => initialFieldSessionRef.current ? 'fields' : appScreenFromHash() ?? 'home');
  const [selectedFieldId, setSelectedFieldId] = useState<string>();
  const [fieldDraft, setFieldDraft] = useState<Field>(() => initialFieldSessionRef.current?.field ?? makeFieldDraft());
  const [fieldWizard, setFieldWizard] = useState<FieldWizard | null>(() => initialFieldSessionRef.current?.wizard ?? null);
  const [fieldFormError, setFieldFormError] = useState('');
  const previousFieldIdRef = useRef<string | undefined>(initialFieldSessionRef.current?.previousFieldId);
  const fieldMapViewportRef = useRef<FieldMapViewport>();
  const [composer, setComposer] = useState<LogType | null>(null);
  const [editingRecordId, setEditingRecordId] = useState<string | null>(null);
  const [quickMenuOpen, setQuickMenuOpen] = useState(false);
  const [composerError, setComposerError] = useState('');
  const [showComposerDetails, setShowComposerDetails] = useState(false);
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>('all');
  const [toast, setToast] = useState<ToastState | null>(null);
  const [demoNoticeVisible, setDemoNoticeVisible] = useState(
    () => typeof window !== 'undefined' && !window.localStorage.getItem('hayfield-log:v1'),
  );
  const [sync, setSync] = useState<{ status: SyncStatus; message: string }>(() => ({
    status: getSheetConfig(loadFarmData().settings) ? 'online' : 'local',
    message: getSheetConfig(loadFarmData().settings) ? 'Sheet connected' : 'Saved locally',
  }));
  const [weatherByField, setWeatherByField] = useState<Record<string, FieldWeather>>({});
  const [weatherLoadByField, setWeatherLoadByField] = useState<Record<string, WeatherLoadState>>({});
  const [weatherRetryNonce, setWeatherRetryNonce] = useState(0);
  const [initialDataHydrated, setInitialDataHydrated] = useState(() => !getSheetConfig(data.settings));
  const weatherBatchKeyRef = useRef<string>();
  const autoSyncedRef = useRef(false);
  const remoteMutationQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [rainDraft, setRainDraft] = useState({
    fieldId: '',
    date: todayISO(),
    inches: '',
    source: 'gauge' as RainLog['source'],
    notes: '',
  });
  const [harvestDraft, setHarvestDraft] = useState({
    fieldId: '',
    mowDate: todayISO(),
    baleDate: todayISO(),
    baleCount: '',
    avgBaleWeightLb: '900',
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
  const [taskDraft, setTaskDraft] = useState({
    name: '',
    description: '',
    dueDate: '',
  });
  const fieldWizardDialogRef = useFocusTrap<HTMLElement>(Boolean(fieldWizard));

  const activeFields = useMemo(() => data.fields.filter((field) => field.active), [data.fields]);
  const allFieldsSelected = selectedFieldId === ALL_FIELDS_VALUE;
  const selectedSavedField = allFieldsSelected
    ? undefined
    : activeFields.find((field) => field.id === selectedFieldId) ?? activeFields[0];
  const effectiveSelectedFieldId = allFieldsSelected ? ALL_FIELDS_VALUE : selectedSavedField?.id;
  const selectedField = fieldWizard ? fieldDraft : selectedSavedField;
  const summary = useMemo(() => getFarmSummary(data), [data]);
  const mapFields = useMemo(() => {
    if (!fieldWizard) return activeFields;
    return [...activeFields.filter((field) => field.id !== fieldDraft.id), fieldDraft];
  }, [activeFields, fieldDraft, fieldWizard]);
  const activityEntries = useMemo(() => buildActivityEntries(data), [data]);
  const sheetConfig = useMemo(() => getSheetConfig(data.settings), [data.settings]);

  const commit = useCallback((next: FarmData, markAsUserData = true) => {
    dataRef.current = next;
    setData(next);
    saveFarmData(next);
    if (markAsUserData) setDemoNoticeVisible(false);
  }, []);

  const setScreen = useCallback((screen: AppScreen) => {
    setAppScreenState(screen);
    if (typeof window !== 'undefined' && window.location.hash !== `#${screen}`) {
      window.history.replaceState(null, '', `#${screen}`);
    }
  }, []);

  const showToast = useCallback((next: ToastState) => setToast(next), []);
  const rememberFieldMapViewport = useCallback((viewport: FieldMapViewport) => {
    fieldMapViewportRef.current = viewport;
  }, []);

  useEffect(() => {
    dataRef.current = data;
  }, [data]);

  useEffect(() => {
    try {
      if (fieldWizard) {
        if (window.location.hash !== '#fields') {
          window.history.replaceState(null, '', '#fields');
        }
        const session: StoredFieldSession = {
          field: fieldDraft,
          wizard: fieldWizard,
          previousFieldId: previousFieldIdRef.current,
        };
        window.localStorage.setItem(FIELD_DRAFT_KEY, JSON.stringify(session));
      } else {
        window.localStorage.removeItem(FIELD_DRAFT_KEY);
      }
    } catch {
      // The active in-memory draft remains usable when browser storage is unavailable.
    }
  }, [fieldDraft, fieldWizard]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    function handleHashChange() {
      const screen = appScreenFromHash();
      if (screen) setAppScreenState(screen);
    }
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  useEffect(() => {
    if (!fieldWizard) {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  }, [appScreen, fieldWizard]);

  useEffect(() => {
    if (!composer && !quickMenuOpen && !fieldWizard) return;
    function closeTopLayer(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (composer) {
        setComposer(null);
        setEditingRecordId(null);
        setComposerError('');
      } else if (quickMenuOpen) {
        setQuickMenuOpen(false);
      } else if (fieldWizard) {
        cancelFieldWizard();
      }
    }
    window.addEventListener('keydown', closeTopLayer);
    return () => window.removeEventListener('keydown', closeTopLayer);
  }, [composer, fieldDraft.boundary.length, fieldDraft.name, fieldWizard, quickMenuOpen]);

  useEffect(() => {
    if (
      !fieldWizard &&
      selectedFieldId !== ALL_FIELDS_VALUE &&
      !activeFields.some((field) => field.id === selectedFieldId)
    ) {
      setSelectedFieldId(activeFields[0]?.id);
    }
  }, [activeFields, fieldWizard, selectedFieldId]);

  useEffect(() => {
    if (!activeFields.length) {
      setRainDraft((draft) => ({ ...draft, fieldId: '' }));
      setHarvestDraft((draft) => ({ ...draft, fieldId: '' }));
      setFertilizerDraft((draft) => ({ ...draft, fieldId: '' }));
      return;
    }
    const fallbackId = selectedSavedField?.id ?? activeFields[0].id;
    if (!activeFields.some((field) => field.id === rainDraft.fieldId) && rainDraft.fieldId !== ALL_FIELDS_VALUE) {
      setRainDraft((draft) => ({ ...draft, fieldId: fallbackId }));
    }
    if (!activeFields.some((field) => field.id === harvestDraft.fieldId)) {
      setHarvestDraft((draft) => ({ ...draft, fieldId: fallbackId }));
    }
    if (!activeFields.some((field) => field.id === fertilizerDraft.fieldId)) {
      setFertilizerDraft((draft) => ({ ...draft, fieldId: fallbackId }));
    }
  }, [activeFields, fertilizerDraft.fieldId, harvestDraft.fieldId, rainDraft.fieldId, selectedSavedField?.id]);

  const pushRecord = useCallback(async (
    sheet: SheetName,
    record: Field | Harvest | RainLog | FertilizerLog | FarmTask,
  ) => {
    const config = getSheetConfig(dataRef.current.settings);
    if (!config) {
      setSync({ status: 'local', message: 'Saved locally' });
      return;
    }
    setSync({ status: 'syncing', message: 'Syncing' });
    const operation = remoteMutationQueueRef.current.then(async () => {
      try {
        await upsertRemoteRecord(config, sheet, record);
        setSync({ status: 'online', message: 'Sheet synced' });
      } catch (error) {
        setSync({
          status: 'error',
          message: error instanceof Error ? 'Saved locally · sync failed' : 'Sync failed',
        });
      }
    });
    remoteMutationQueueRef.current = operation;
    await operation;
  }, []);

  const deleteRecord = useCallback(async (sheet: SheetName, id: string) => {
    const config = getSheetConfig(dataRef.current.settings);
    if (!config) {
      setSync({ status: 'local', message: 'Saved locally' });
      return;
    }
    setSync({ status: 'syncing', message: 'Syncing' });
    const operation = remoteMutationQueueRef.current.then(async () => {
      try {
        await deleteRemoteRecord(config, sheet, id);
        setSync({ status: 'online', message: 'Sheet synced' });
      } catch {
        setSync({ status: 'error', message: 'Saved locally · sync failed' });
      }
    });
    remoteMutationQueueRef.current = operation;
    await operation;
  }, []);

  const syncFromSheet = useCallback(async () => {
    const current = dataRef.current;
    const config = getSheetConfig(current.settings);
    if (!config) return;
    setSync({ status: 'syncing', message: 'Syncing' });
    try {
      const remote = await fetchRemoteFarmData(config);
      const latest = dataRef.current;
      const next: FarmData = {
        fields: mergeRecordSets(latest.fields, remote.fields),
        harvests: mergeRecordSets(latest.harvests, remote.harvests),
        rainLogs: mergeRecordSets(latest.rainLogs, remote.rainLogs),
        fertilizerLogs: mergeRecordSets(latest.fertilizerLogs, remote.fertilizerLogs),
        tasks: mergeRecordSets(latest.tasks, remote.tasks),
        settings: latest.settings,
      };
      commit(next, false);
      setSync({ status: 'online', message: 'Sheet synced' });
    } catch {
      setSync({ status: 'error', message: 'Local data ready · sync failed' });
    }
  }, [commit]);

  useEffect(() => {
    if (!sheetConfig) {
      setInitialDataHydrated(true);
      return;
    }
    if (autoSyncedRef.current) return;
    autoSyncedRef.current = true;
    void syncFromSheet().finally(() => setInitialDataHydrated(true));
  }, [sheetConfig, syncFromSheet]);

  useEffect(() => {
    if (!initialDataHydrated) return;
    const locations = activeFields.flatMap((field) => {
      const point = getFieldWeatherPoint(field);
      return point ? [{ fieldId: field.id, latitude: point.lat, longitude: point.lng }] : [];
    });
    if (!locations.length) {
      weatherBatchKeyRef.current = undefined;
      return;
    }

    const batchKey = locations
      .map((location) => weatherPointKey(location.fieldId, { lat: location.latitude, lng: location.longitude }))
      .join('|');
    if (weatherBatchKeyRef.current === batchKey) return;
    weatherBatchKeyRef.current = batchKey;

    setWeatherByField((current) => {
      const next = { ...current };
      locations.forEach((location) => delete next[location.fieldId]);
      return next;
    });

    setWeatherLoadByField((current) => {
      const next = { ...current };
      locations.forEach((location) => {
        next[location.fieldId] = {
          status: 'loading',
          pointKey: weatherPointKey(location.fieldId, { lat: location.latitude, lng: location.longitude }),
        };
      });
      return next;
    });

    void fetchFieldsWeather(locations)
      .then((weather) => {
        if (weatherBatchKeyRef.current !== batchKey) return;
        setWeatherByField((current) => ({ ...current, ...weather }));
        setWeatherLoadByField((current) => {
          const next = { ...current };
          locations.forEach((location) => {
            next[location.fieldId] = {
              status: 'ready',
              pointKey: weatherPointKey(location.fieldId, { lat: location.latitude, lng: location.longitude }),
            };
          });
          return next;
        });
      })
      .catch((error) => {
        if (weatherBatchKeyRef.current !== batchKey) return;
        setWeatherLoadByField((current) => {
          const next = { ...current };
          locations.forEach((location) => {
            next[location.fieldId] = {
              status: 'error',
              pointKey: weatherPointKey(location.fieldId, { lat: location.latitude, lng: location.longitude }),
              message: error instanceof Error ? error.message : 'Weather request failed',
            };
          });
          return next;
        });
      });
  }, [activeFields, initialDataHydrated, weatherRetryNonce]);

  function navigate(screen: AppScreen) {
    if (fieldWizard) {
      if (fieldDraftHasChanges() && !window.confirm('Discard your unsaved field changes?')) return;
      closeFieldWizard();
    }
    if (screen === 'fields' && appScreen !== 'fields') {
      fieldMapViewportRef.current = undefined;
    }
    setQuickMenuOpen(false);
    setScreen(screen);
  }

  function selectField(fieldId: string) {
    setSelectedFieldId(fieldId);
    if (fieldId === ALL_FIELDS_VALUE) {
      setRainDraft((draft) => ({ ...draft, fieldId: ALL_FIELDS_VALUE }));
      return;
    }
    setRainDraft((draft) => ({ ...draft, fieldId }));
    setHarvestDraft((draft) => ({ ...draft, fieldId }));
    setFertilizerDraft((draft) => ({ ...draft, fieldId }));
  }

  function beginFieldCreation() {
    if (appScreen !== 'fields') {
      fieldMapViewportRef.current = undefined;
    }
    previousFieldIdRef.current = effectiveSelectedFieldId;
    const draft = makeFieldDraft(activeFields.length);
    setFieldDraft(draft);
    setSelectedFieldId(draft.id);
    setFieldWizard({ mode: 'create', step: 1, manualAcres: false });
    setFieldFormError('');
    setQuickMenuOpen(false);
    setScreen('fields');
  }

  function beginFieldEdit(field: Field, step: 1 | 2 = 2) {
    previousFieldIdRef.current = effectiveSelectedFieldId;
    setFieldDraft({ ...field, boundary: [...field.boundary], holes: field.holes?.map((hole) => [...hole]) });
    setSelectedFieldId(field.id);
    setFieldWizard({ mode: 'edit', step, manualAcres: step === 2 && field.boundary.length < 3 });
    setFieldFormError('');
    setScreen('fields');
  }

  function closeFieldWizard() {
    if (previousFieldIdRef.current === ALL_FIELDS_VALUE) {
      fieldMapViewportRef.current = undefined;
    }
    setFieldWizard(null);
    setFieldFormError('');
    setSelectedFieldId(previousFieldIdRef.current ?? activeFields[0]?.id);
  }

  function cancelFieldWizard() {
    if (fieldDraftHasChanges() && !window.confirm('Discard your unsaved field changes?')) return;
    closeFieldWizard();
  }

  function fieldDraftHasChanges() {
    if (!fieldWizard) return false;
    if (fieldWizard.mode === 'create') {
      return Boolean(
        fieldDraft.boundary.length ||
        fieldDraft.name.trim() ||
        fieldDraft.acres ||
        fieldDraft.notes.trim() ||
        fieldDraft.fertilizerIntervalDays !== 50,
      );
    }
    const saved = dataRef.current.fields.find((field) => field.id === fieldDraft.id);
    return !saved || JSON.stringify(saved) !== JSON.stringify(fieldDraft);
  }

  function updateFieldBoundary(fieldId: string, boundary: LatLngPoint[], holes?: LatLngPoint[][]) {
    if (!fieldWizard || fieldDraft.id !== fieldId) return;
    setFieldDraft((current) => {
      const next = { ...current, boundary, holes: holes ?? current.holes ?? [] };
      return { ...next, acres: getCalculatedFieldAcres({ ...next, acres: 0 }) };
    });
  }

  function continueFieldWizard() {
    if (!fieldWizard) return;
    if (!fieldWizard.manualAcres && !isValidFieldBoundary(fieldDraft.boundary)) {
      setFieldFormError(
        fieldDraft.boundary.length < 3
          ? 'Add at least three corners to finish the outline.'
          : 'Adjust the outline so its edges do not cross and it encloses a usable area.',
      );
      return;
    }
    setFieldFormError('');
    setFieldWizard({ ...fieldWizard, step: 2 });
  }

  function chooseManualAcres() {
    if (!fieldWizard) return;
    setFieldFormError('');
    setFieldWizard({ ...fieldWizard, step: 2, manualAcres: true });
  }

  function saveField() {
    if (!fieldWizard) return;
    if (!fieldDraft.name.trim()) {
      setFieldFormError('Give this field a name before saving.');
      return;
    }
    if (!fieldWizard.manualAcres && !isValidFieldBoundary(fieldDraft.boundary)) {
      setFieldWizard({ ...fieldWizard, step: 1 });
      setFieldFormError('Finish a valid field outline before saving.');
      return;
    }
    if (fieldWizard.manualAcres && Number(fieldDraft.acres) <= 0) {
      setFieldFormError('Enter the field acreage, or return and draw its outline.');
      return;
    }

    const now = new Date().toISOString();
    const center = calculateBoundaryCenter(fieldDraft.boundary);
    const calculatedAcres = getCalculatedFieldAcres(fieldDraft);
    const savedField: Field = {
      ...fieldDraft,
      name: fieldDraft.name.trim(),
      acres: calculatedAcres || Number(fieldDraft.acres || 0),
      latitude: center?.lat ?? fieldDraft.latitude,
      longitude: center?.lng ?? fieldDraft.longitude,
      fertilizerIntervalDays: Number(fieldDraft.fertilizerIntervalDays || 50),
      active: true,
      createdAt: fieldDraft.createdAt || now,
      updatedAt: now,
    };
    const current = dataRef.current;
    const exists = current.fields.some((field) => field.id === savedField.id);
    const next = {
      ...current,
      fields: exists
        ? current.fields.map((field) => (field.id === savedField.id ? savedField : field))
        : [...current.fields, savedField],
    };
    weatherBatchKeyRef.current = undefined;
    commit(next);
    setFieldWizard(null);
    setSelectedFieldId(savedField.id);
    setRainDraft((draft) => ({ ...draft, fieldId: savedField.id }));
    setHarvestDraft((draft) => ({ ...draft, fieldId: savedField.id }));
    setFertilizerDraft((draft) => ({ ...draft, fieldId: savedField.id }));
    setWeatherByField((currentWeather) => {
      const nextWeather = { ...currentWeather };
      delete nextWeather[savedField.id];
      return nextWeather;
    });
    setWeatherLoadByField((currentLoads) => {
      const nextLoads = { ...currentLoads };
      delete nextLoads[savedField.id];
      return nextLoads;
    });
    void pushRecord('Fields', savedField);
    showToast({
      message: `${savedField.name} ${exists ? 'updated' : 'created'} · ${formatNumber(savedField.acres, 1)} acres`,
      ...(!exists ? { actionLabel: 'Add another', onAction: beginFieldCreation } : {}),
    });
  }

  function archiveField(field: Field) {
    if (!window.confirm(`Archive ${field.name}? Its activity history will be kept.`)) return;
    const archived = { ...field, active: false, updatedAt: new Date().toISOString() };
    const current = dataRef.current;
    commit({
      ...current,
      fields: current.fields.map((item) => (item.id === field.id ? archived : item)),
    });
    if (selectedFieldId !== ALL_FIELDS_VALUE) {
      setSelectedFieldId(activeFields.find((item) => item.id !== field.id)?.id);
    }
    void pushRecord('Fields', archived);
    showToast({
      message: `${field.name} archived`,
      actionLabel: 'Undo',
      onAction: () => {
        const latest = dataRef.current;
        const restored = { ...field, active: true, updatedAt: new Date().toISOString() };
        commit({
          ...latest,
          fields: latest.fields.map((item) => (item.id === field.id ? restored : item)),
        });
        if (selectedFieldId !== ALL_FIELDS_VALUE) {
          setSelectedFieldId(field.id);
        }
        void pushRecord('Fields', restored);
      },
    });
  }

  function retryFieldWeather() {
    weatherBatchKeyRef.current = undefined;
    setWeatherLoadByField((current) => {
      const next = { ...current };
      activeFields.forEach((field) => delete next[field.id]);
      return next;
    });
    setWeatherByField((current) => {
      const next = { ...current };
      activeFields.forEach((field) => delete next[field.id]);
      return next;
    });
    setWeatherRetryNonce((value) => value + 1);
  }

  function openComposer(type: LogType) {
    setEditingRecordId(null);
    setComposer(type);
    setQuickMenuOpen(false);
    setComposerError('');
    setShowComposerDetails(false);
  }

  function closeComposer() {
    setComposer(null);
    setEditingRecordId(null);
    setComposerError('');
  }

  function editActivity(entry: ActivityEntry) {
    const current = dataRef.current;
    let showDetails = false;

    if (entry.type === 'rain') {
      const record = current.rainLogs.find((item) => item.id === entry.id);
      if (!record) return;
      setRainDraft({
        fieldId: record.fieldId,
        date: record.date,
        inches: String(record.inches),
        source: record.source,
        notes: record.notes,
      });
      showDetails = Boolean(record.notes || record.source !== 'gauge');
    } else if (entry.type === 'harvest') {
      const record = current.harvests.find((item) => item.id === entry.id);
      if (!record) return;
      setHarvestDraft({
        fieldId: record.fieldId,
        mowDate: record.mowDate,
        baleDate: record.baleDate,
        baleCount: String(record.baleCount),
        avgBaleWeightLb: String(record.avgBaleWeightLb),
        notes: record.notes,
      });
      showDetails = Boolean(record.notes);
    } else if (entry.type === 'fertilizer') {
      const record = current.fertilizerLogs.find((item) => item.id === entry.id);
      if (!record) return;
      setFertilizerDraft({
        fieldId: record.fieldId,
        date: record.date,
        product: record.product,
        rate: record.rate,
        cost: record.cost ? String(record.cost) : '',
        notes: record.notes,
      });
      showDetails = Boolean(record.cost || record.notes);
    } else {
      const record = current.tasks.find((item) => item.id === entry.id);
      if (!record) return;
      setTaskDraft({
        name: record.name,
        description: record.description,
        dueDate: record.dueDate ?? '',
      });
    }

    setEditingRecordId(entry.id);
    setComposer(entry.type);
    setQuickMenuOpen(false);
    setComposerError('');
    setShowComposerDetails(showDetails);
  }

  function saveRain(event?: FormEvent) {
    event?.preventDefault();
    const current = dataRef.current;
    const editingRecord = editingRecordId
      ? current.rainLogs.find((item) => item.id === editingRecordId)
      : undefined;
    if (editingRecordId && !editingRecord) {
      setComposerError('This rain entry could not be found.');
      return;
    }
    if (!activeFields.length && !editingRecord) {
      setComposerError('Add a field before logging rain.');
      return;
    }
    if (!isValidDateInput(rainDraft.date)) {
      setComposerError('Choose a valid date.');
      return;
    }
    const inches = Number(rainDraft.inches);
    if (!Number.isFinite(inches) || inches <= 0) {
      setComposerError('Enter a rain amount greater than zero.');
      return;
    }
    if (editingRecord && rainDraft.fieldId === ALL_FIELDS_VALUE) {
      setComposerError('Choose one field when editing a rain entry.');
      return;
    }
    const fieldIds = rainDraft.fieldId === ALL_FIELDS_VALUE
      ? activeFields.map((field) => field.id)
      : [rainDraft.fieldId];
    if (!fieldIds.every((fieldId) => current.fields.some((field) => field.id === fieldId))) {
      setComposerError('Choose a field.');
      return;
    }
    const now = new Date().toISOString();
    const records: RainLog[] = fieldIds.map((fieldId) => ({
      id: editingRecord?.id ?? createId('rain'),
      fieldId,
      date: rainDraft.date,
      inches,
      source: rainDraft.source,
      notes: rainDraft.notes.trim(),
      createdAt: editingRecord?.createdAt ?? now,
      updatedAt: now,
    }));
    commit({
      ...current,
      rainLogs: editingRecord
        ? current.rainLogs.map((item) => (item.id === editingRecord.id ? records[0] : item))
        : [...records, ...current.rainLogs],
    });
    records.forEach((record) => void pushRecord('Rain', record));
    setRainDraft((draft) => ({ ...draft, inches: '', notes: '' }));
    closeComposer();
    showToast({ message: editingRecord ? 'Rain entry updated' : rainDraft.fieldId === ALL_FIELDS_VALUE ? 'Rain logged for all fields' : 'Rain entry saved' });
  }

  function saveHarvest(event?: FormEvent) {
    event?.preventDefault();
    const current = dataRef.current;
    const editingRecord = editingRecordId
      ? current.harvests.find((item) => item.id === editingRecordId)
      : undefined;
    if (editingRecordId && !editingRecord) {
      setComposerError('This harvest entry could not be found.');
      return;
    }
    if (!current.fields.some((field) => field.id === harvestDraft.fieldId)) {
      setComposerError('Choose a field.');
      return;
    }
    if (!isValidDateInput(harvestDraft.mowDate) || !isValidDateInput(harvestDraft.baleDate)) {
      setComposerError('Choose valid mow and bale dates.');
      return;
    }
    if (harvestDraft.baleDate < harvestDraft.mowDate) {
      setComposerError('Bale date cannot be before the mow date.');
      return;
    }
    const baleCount = Number(harvestDraft.baleCount);
    const avgWeight = Number(harvestDraft.avgBaleWeightLb);
    if (!Number.isFinite(baleCount) || baleCount <= 0) {
      setComposerError('Enter the number of bales.');
      return;
    }
    if (!Number.isFinite(avgWeight) || avgWeight <= 0) {
      setComposerError('Enter an average bale weight.');
      return;
    }
    const now = new Date().toISOString();
    const record: Harvest = {
      ...editingRecord,
      id: editingRecord?.id ?? createId('harvest'),
      fieldId: harvestDraft.fieldId,
      mowDate: harvestDraft.mowDate,
      baleDate: harvestDraft.baleDate,
      baleCount,
      avgBaleWeightLb: avgWeight,
      totalTons: (baleCount * avgWeight) / 2000,
      notes: harvestDraft.notes.trim(),
      createdAt: editingRecord?.createdAt ?? now,
      updatedAt: now,
    };
    commit({
      ...current,
      harvests: editingRecord
        ? current.harvests.map((item) => (item.id === editingRecord.id ? record : item))
        : [record, ...current.harvests],
    });
    void pushRecord('Harvests', record);
    setHarvestDraft((draft) => ({ ...draft, baleCount: '', notes: '' }));
    closeComposer();
    showToast({ message: `Harvest ${editingRecord ? 'updated' : 'saved'} · ${formatNumber(record.totalTons, 1)} tons` });
  }

  function saveFertilizer(event?: FormEvent) {
    event?.preventDefault();
    const current = dataRef.current;
    const editingRecord = editingRecordId
      ? current.fertilizerLogs.find((item) => item.id === editingRecordId)
      : undefined;
    if (editingRecordId && !editingRecord) {
      setComposerError('This fertilizer entry could not be found.');
      return;
    }
    if (!current.fields.some((field) => field.id === fertilizerDraft.fieldId)) {
      setComposerError('Choose a field.');
      return;
    }
    if (!isValidDateInput(fertilizerDraft.date)) {
      setComposerError('Choose a valid date.');
      return;
    }
    if (!fertilizerDraft.product.trim()) {
      setComposerError('Enter the product applied.');
      return;
    }
    const now = new Date().toISOString();
    const record: FertilizerLog = {
      id: editingRecord?.id ?? createId('fertilizer'),
      fieldId: fertilizerDraft.fieldId,
      date: fertilizerDraft.date,
      product: fertilizerDraft.product.trim(),
      rate: fertilizerDraft.rate.trim(),
      cost: Number(fertilizerDraft.cost || 0),
      notes: fertilizerDraft.notes.trim(),
      createdAt: editingRecord?.createdAt ?? now,
      updatedAt: now,
    };
    commit({
      ...current,
      fertilizerLogs: editingRecord
        ? current.fertilizerLogs.map((item) => (item.id === editingRecord.id ? record : item))
        : [record, ...current.fertilizerLogs],
    });
    void pushRecord('Fertilizer', record);
    setFertilizerDraft((draft) => ({ ...draft, product: '', rate: '', cost: '', notes: '' }));
    closeComposer();
    showToast({ message: `Fertilizer application ${editingRecord ? 'updated' : 'saved'}` });
  }

  function saveTask(event?: FormEvent) {
    event?.preventDefault();
    const current = dataRef.current;
    const editingRecord = editingRecordId
      ? current.tasks.find((item) => item.id === editingRecordId)
      : undefined;
    if (editingRecordId && !editingRecord) {
      setComposerError('This task could not be found.');
      return;
    }
    const name = taskDraft.name.trim();
    if (!name) {
      setComposerError('Enter a task name.');
      return;
    }
    if (taskDraft.dueDate && !isValidDateInput(taskDraft.dueDate)) {
      setComposerError('Choose a valid due date.');
      return;
    }
    const now = new Date().toISOString();
    const record: FarmTask = {
      id: editingRecord?.id ?? createId('task'),
      name,
      description: taskDraft.description.trim(),
      dueDate: taskDraft.dueDate || undefined,
      createdAt: editingRecord?.createdAt ?? now,
      updatedAt: now,
    };
    commit({
      ...current,
      tasks: editingRecord
        ? current.tasks.map((item) => (item.id === editingRecord.id ? record : item))
        : [record, ...current.tasks],
    });
    void pushRecord('Tasks', record);
    setTaskDraft({ name: '', description: '', dueDate: '' });
    if (appScreen === 'activity') selectField(ALL_FIELDS_VALUE);
    closeComposer();
    showToast({ message: editingRecord ? 'Task updated' : 'Task added' });
  }

  function deleteActivity(entry: ActivityEntry) {
    const current = dataRef.current;
    if (entry.type === 'rain') {
      const record = current.rainLogs.find((item) => item.id === entry.id);
      if (!record) return;
      commit({ ...current, rainLogs: current.rainLogs.filter((item) => item.id !== entry.id) });
      void deleteRecord('Rain', entry.id);
      showToast({ message: 'Rain entry removed', actionLabel: 'Undo', onAction: () => restoreRain(record) });
      return;
    }
    if (entry.type === 'harvest') {
      const record = current.harvests.find((item) => item.id === entry.id);
      if (!record) return;
      commit({ ...current, harvests: current.harvests.filter((item) => item.id !== entry.id) });
      void deleteRecord('Harvests', entry.id);
      showToast({ message: 'Harvest entry removed', actionLabel: 'Undo', onAction: () => restoreHarvest(record) });
      return;
    }
    if (entry.type === 'task') {
      const record = current.tasks.find((item) => item.id === entry.id);
      if (!record) return;
      commit({ ...current, tasks: current.tasks.filter((item) => item.id !== entry.id) });
      void deleteRecord('Tasks', entry.id);
      showToast({ message: 'Task removed', actionLabel: 'Undo', onAction: () => restoreTask(record) });
      return;
    }
    const record = current.fertilizerLogs.find((item) => item.id === entry.id);
    if (!record) return;
    commit({ ...current, fertilizerLogs: current.fertilizerLogs.filter((item) => item.id !== entry.id) });
    void deleteRecord('Fertilizer', entry.id);
    showToast({ message: 'Fertilizer entry removed', actionLabel: 'Undo', onAction: () => restoreFertilizer(record) });
  }

  function restoreRain(record: RainLog) {
    const current = dataRef.current;
    if (current.rainLogs.some((item) => item.id === record.id)) return;
    commit({ ...current, rainLogs: [record, ...current.rainLogs] });
    void pushRecord('Rain', record);
  }

  function restoreHarvest(record: Harvest) {
    const current = dataRef.current;
    if (current.harvests.some((item) => item.id === record.id)) return;
    commit({ ...current, harvests: [record, ...current.harvests] });
    void pushRecord('Harvests', record);
  }

  function restoreFertilizer(record: FertilizerLog) {
    const current = dataRef.current;
    if (current.fertilizerLogs.some((item) => item.id === record.id)) return;
    commit({ ...current, fertilizerLogs: [record, ...current.fertilizerLogs] });
    void pushRecord('Fertilizer', record);
  }

  function restoreTask(record: FarmTask) {
    const current = dataRef.current;
    if (current.tasks.some((item) => item.id === record.id)) return;
    commit({ ...current, tasks: [record, ...current.tasks] });
    void pushRecord('Tasks', record);
  }

  function startFresh() {
    const current = dataRef.current;
    const next: FarmData = {
      fields: [],
      harvests: [],
      rainLogs: [],
      fertilizerLogs: [],
      tasks: [],
      settings: current.settings,
    };
    commit(next);
    setSelectedFieldId(undefined);
    showToast({ message: 'Fresh workspace ready' });
  }

  function fieldName(fieldId: string) {
    return data.fields.find((field) => field.id === fieldId)?.name ?? 'Archived field';
  }

  function bestWindowForField(fieldId: string) {
    return weatherByField[fieldId]?.windows?.[0];
  }

  const currentMeta = screenMeta[appScreen];
  const greeting = getGreeting();

  return (
    <div className={fieldWizard ? 'app-shell wizard-open' : 'app-shell'}>
      <a className="skip-link" href="#main-content">Skip to main content</a>
      <AppNavigation
        activeScreen={appScreen}
        farmName={data.settings.farmName || 'Hayfield Log'}
        summary={summary}
        onNavigate={navigate}
        onQuickLog={() => setQuickMenuOpen(true)}
      />

      <main id="main-content" className={appScreen === 'fields' ? 'app-main fields-main' : 'app-main'}>
        {!fieldWizard && appScreen !== 'fields' && (
          <PageHeader
            eyebrow={appScreen === 'home' ? greeting : currentMeta.eyebrow}
            title={appScreen === 'home' ? 'Here’s what needs attention' : currentMeta.title}
            fields={activeFields}
            selectedFieldId={effectiveSelectedFieldId}
            sync={sync}
            onSelectField={selectField}
            onAddField={beginFieldCreation}
            onQuickLog={() => setQuickMenuOpen(true)}
          />
        )}

        {appScreen === 'home' && renderHome()}
        {appScreen === 'fields' && renderFields()}
        {appScreen === 'weather' && renderWeather()}
        {appScreen === 'activity' && renderActivity()}
      </main>

      {quickMenuOpen && (
        <QuickActionMenu
          onClose={() => setQuickMenuOpen(false)}
          onChooseLog={openComposer}
        />
      )}

      {composer && (
        <LogComposer
          type={composer}
          fields={editingRecordId ? data.fields : activeFields}
          isEditing={Boolean(editingRecordId)}
          rainDraft={rainDraft}
          harvestDraft={harvestDraft}
          fertilizerDraft={fertilizerDraft}
          taskDraft={taskDraft}
          error={composerError}
          showDetails={showComposerDetails}
          onSetRainDraft={setRainDraft}
          onSetHarvestDraft={setHarvestDraft}
          onSetFertilizerDraft={setFertilizerDraft}
          onSetTaskDraft={setTaskDraft}
          onToggleDetails={() => setShowComposerDetails((value) => !value)}
          onClose={closeComposer}
          onSaveRain={saveRain}
          onSaveHarvest={saveHarvest}
          onSaveFertilizer={saveFertilizer}
          onSaveTask={saveTask}
        />
      )}

      {toast && (
        <div className="toast" role="status" aria-live="polite">
          <CheckCircle2 size={20} />
          <span>{toast.message}</span>
          {toast.actionLabel && toast.onAction && (
            <button type="button" onClick={() => {
              toast.onAction?.();
              setToast(null);
            }}>
              {toast.actionLabel}
            </button>
          )}
          <button type="button" className="toast-close" aria-label="Dismiss notification" onClick={() => setToast(null)}>
            <X size={17} />
          </button>
        </div>
      )}
    </div>
  );

  function renderHome() {
    const field = selectedSavedField;
    const fieldStats = field ? getFieldStats(field, data) : undefined;
    const averageFieldRain7 = activeFields.length
      ? activeFields.reduce((sum, item) => sum + getFieldStats(item, data).latestRain7, 0) / activeFields.length
      : 0;
    const bestWindows = activeFields
      .map((item) => ({ field: item, window: bestWindowForField(item.id) }))
      .filter((item): item is { field: Field; window: MowWindow } => Boolean(item.window))
      .sort((a, b) => b.window.score - a.window.score);
    const best = bestWindows[0];
    const dueFields = activeFields.filter((item) => getFieldStats(item, data).fertilizerDue);
    const unmappedFields = activeFields.filter((item) => item.boundary.length < 3);
    const today = todayISO();
    const taskWindowEnd = addDaysISO(today, 7);
    const upcomingTasks = data.tasks
      .filter((task) => Boolean(task.dueDate) && task.dueDate! >= today && task.dueDate! <= taskWindowEnd)
      .sort((a, b) => a.dueDate!.localeCompare(b.dueDate!));
    const recentActivity = activityEntries.filter((entry) => entry.type !== 'task').slice(0, 5);
    const hasWeatherLocation = activeFields.some((item) => Boolean(getFieldWeatherPoint(item)));
    let emptyDecisionTitle = 'Checking upcoming mowing windows';
    let emptyDecisionDetail = 'The field forecast is loading. You can review daily conditions while we score the next window.';
    let emptyDecisionAction = 'Open weather';
    let onEmptyDecisionAction = () => navigate('weather');

    if (!activeFields.length) {
      emptyDecisionTitle = 'Add a field to unlock your forecast';
      emptyDecisionDetail = 'A field location powers drying windows, rain context, and planning.';
      emptyDecisionAction = 'Add your first field';
      onEmptyDecisionAction = beginFieldCreation;
    } else if (!hasWeatherLocation) {
      emptyDecisionTitle = 'Outline a field to unlock its forecast';
      emptyDecisionDetail = 'Trace a boundary once to calculate acreage and build a local drying outlook.';
      emptyDecisionAction = 'Outline a field';
      onEmptyDecisionAction = () => beginFieldEdit(activeFields[0], 1);
    }

    return (
      <div className="page-stack home-page">
        {demoNoticeVisible && (
          <section className="demo-notice" aria-label="Example data notice">
            <span className="demo-icon"><Sprout size={19} /></span>
            <div>
              <strong>You’re viewing an example farm</strong>
              <p>Explore freely, or start with a clean workspace. Changes stay on this device.</p>
            </div>
            <div className="demo-actions">
              <button type="button" className="button secondary compact" onClick={() => setDemoNoticeVisible(false)}>Keep exploring</button>
              <button type="button" className="button primary compact" onClick={startFresh}>Start fresh</button>
            </div>
          </section>
        )}

        <section className="home-hero-grid">
          <article className="decision-card">
            <div className="decision-copy">
              <span className="overline"><CloudSun size={16} /> Best upcoming mowing window</span>
              {best ? (
                <>
                  <h2>{formatWindowRange(best.window)}</h2>
                  <p><strong>{best.field.name}</strong> has the strongest three-day drying outlook.</p>
                  <div className="decision-facts">
                    <span><CloudRain size={16} /> {formatNumber(best.window.threeDayRain, 2)} in expected</span>
                    <span><Wind size={16} /> {formatNumber(best.window.maxWindMph, 0)} mph max</span>
                  </div>
                </>
              ) : (
                <>
                  <h2>{emptyDecisionTitle}</h2>
                  <p>{emptyDecisionDetail}</p>
                </>
              )}
              <button type="button" className="button light" onClick={() => {
                if (best) {
                  selectField(best.field.id);
                  navigate('weather');
                } else {
                  onEmptyDecisionAction();
                }
              }}>
                {best ? 'Open forecast' : emptyDecisionAction}
                <ArrowRight size={17} />
              </button>
            </div>
            <div className="score-orbit" role="img" aria-label={best ? `Drying score ${best.window.score} out of 100` : 'No drying score'}>
              <span>{best?.window.score ?? '—'}</span>
              <small>Drying score</small>
            </div>
          </article>

          <aside className="quick-actions-card panel-card">
            <div className="section-heading">
              <div><span className="overline">Quick log</span><h2>Record work in seconds</h2></div>
            </div>
            <div className="quick-action-list">
              <QuickAction icon={Droplets} label="Rain" detail="Gauge reading" tone="blue" onClick={() => openComposer('rain')} />
              <QuickAction icon={Scissors} label="Harvest" detail="Mow and bale" tone="green" onClick={() => openComposer('harvest')} />
              <QuickAction icon={Beaker} label="Fertilizer" detail="Product and rate" tone="amber" onClick={() => openComposer('fertilizer')} />
            </div>
          </aside>
        </section>

        <section className="metric-strip" aria-label="Farm summary">
          <SummaryMetric label="Managed acres" value={formatNumber(summary.acres, 1)} unit="ac" detail={`${summary.fieldCount} active fields`} />
          <SummaryMetric label="Season production" value={formatNumber(summary.seasonTons, 1)} unit="tons" detail="Baled this season" />
          <SummaryMetric label="Farm production rate" value={formatNumber(summary.avgTonsPerAcre, 2)} unit="t/ac" detail="Season tons per managed acre" />
          <SummaryMetric
            label={allFieldsSelected ? 'Avg. 7-day rainfall' : '7-day rainfall'}
            value={formatNumber(allFieldsSelected ? averageFieldRain7 : fieldStats?.latestRain7 ?? 0, 2)}
            unit="in"
            detail={allFieldsSelected ? `Across ${activeFields.length} fields` : field?.name ?? 'Select a field'}
          />
        </section>

        <section className="home-detail-grid">
          <article className="panel-card field-status-card">
            <div className="section-heading">
              <div><span className="overline">Field status</span><h2>What needs attention</h2></div>
              <button type="button" className="text-action" onClick={() => navigate('fields')}>View fields <ChevronRight size={16} /></button>
            </div>
            {activeFields.length ? (
              <div className="field-status-list">
                {activeFields.slice(0, 4).map((item) => {
                  const stats = getFieldStats(item, data);
                  const window = bestWindowForField(item.id);
                  const weatherState = weatherLoadByField[item.id]?.status;
                  const status = item.boundary.length < 3
                    ? 'Outline needed'
                    : stats.fertilizerDue
                      ? 'Review fertility'
                      : window
                        ? `${window.label} drying window`
                        : weatherState === 'error'
                          ? 'Forecast unavailable'
                          : weatherState === 'loading'
                            ? 'Forecast loading'
                            : 'No window scored';
                  const needsAttention = stats.fertilizerDue || item.boundary.length < 3 || weatherState === 'error';
                  return (
                    <button type="button" className="field-status-row" key={item.id} onClick={() => {
                      selectField(item.id);
                      navigate('fields');
                    }}>
                      <span className="field-color" style={{ background: item.color }} />
                      <span className="field-row-copy">
                        <strong>{item.name}</strong>
                        <small>{formatNumber(getCalculatedFieldAcres(item), 1)} acres</small>
                      </span>
                      <span className={needsAttention ? 'status-pill attention' : 'status-pill'}>{status}</span>
                      <ChevronRight size={17} />
                    </button>
                  );
                })}
              </div>
            ) : (
              <EmptyState icon={Map} title="No fields yet" message="Outline your first field to start planning." action="Add field" onAction={beginFieldCreation} />
            )}
          </article>

          <article className="panel-card attention-card">
            <div className="section-heading">
              <div><span className="overline">Today’s checklist</span><h2>{dueFields.length + unmappedFields.length + upcomingTasks.length ? 'A few things to review' : 'You’re caught up'}</h2></div>
            </div>
            <div className="checklist">
              {upcomingTasks.map((task) => (
                <button type="button" key={task.id} onClick={() => {
                  selectField(ALL_FIELDS_VALUE);
                  setActivityFilter('task');
                  navigate('activity');
                }}>
                  <span className="task-icon neutral"><ListTodo size={18} /></span>
                  <span><strong>{task.name}</strong><small>{task.description ? `${task.description} · ` : ''}Due {formatDate(task.dueDate!)}</small></span>
                  <ChevronRight size={17} />
                </button>
              ))}
              {dueFields.slice(0, 2).map((item) => (
                <button type="button" key={`fert-${item.id}`} onClick={() => {
                  selectField(item.id);
                  navigate('activity');
                }}>
                  <span className="task-icon amber"><Beaker size={18} /></span>
                  <span><strong>Review {item.name} fertility</strong><small>A harvest or interval has triggered a review.</small></span>
                  <ChevronRight size={17} />
                </button>
              ))}
              {unmappedFields.slice(0, 2).map((item) => (
                <button type="button" key={`map-${item.id}`} onClick={() => beginFieldEdit(item, 1)}>
                  <span className="task-icon green"><MapPin size={18} /></span>
                  <span><strong>Outline {item.name}</strong><small>Add its boundary for precise acreage and planning.</small></span>
                  <ChevronRight size={17} />
                </button>
              ))}
              {!dueFields.length && !unmappedFields.length && !upcomingTasks.length && (
                <div className="all-clear"><CheckCircle2 size={24} /><span><strong>No urgent tasks</strong><small>We’ll surface upcoming tasks and field reminders here.</small></span></div>
              )}
            </div>
          </article>

          <article className="panel-card recent-card">
            <div className="section-heading">
              <div><span className="overline">Recent work</span><h2>Activity</h2></div>
              <button type="button" className="text-action" onClick={() => navigate('activity')}>View all <ChevronRight size={16} /></button>
            </div>
            {recentActivity.length ? (
              <ActivityList entries={recentActivity} fieldName={fieldName} compact />
            ) : (
              <EmptyState icon={Activity} title="Nothing logged yet" message="Rain, harvest, fertilizer, and tasks will appear here." action="Quick log" onAction={() => setQuickMenuOpen(true)} />
            )}
          </article>
        </section>
      </div>
    );
  }

  function renderFields() {
    if (fieldWizard) return renderFieldWizard();
    const field = selectedSavedField;
    const stats = field ? getFieldStats(field, data) : undefined;
    const lastRain = field ? getFieldRain(field.id, data.rainLogs)[0] : undefined;

    return (
      <div className="fields-page">
        <header className="fields-page-header">
          <div>
            <span className="overline">Your land</span>
            <h1>Fields</h1>
            <p>{summary.fieldCount ? `${summary.fieldCount} fields · ${formatNumber(summary.acres, 1)} managed acres` : 'Create your first field to get started'}</p>
          </div>
          <div className="fields-header-actions">
            {activeFields.length > 0 && (
              <FieldSwitcher
                fields={activeFields}
                selectedFieldId={effectiveSelectedFieldId}
                onSelectField={selectField}
              />
            )}
            <SyncBadge sync={sync} />
            <button type="button" className="button primary" onClick={beginFieldCreation}><Plus size={18} /> Add field</button>
          </div>
        </header>

        <div className="fields-layout">
          <section className="field-map-card" aria-label="Fields map">
            <MapErrorBoundary>
              <Suspense fallback={<MapLoading />}>
                <FieldMap
                  fields={activeFields}
                  selectedFieldId={field?.id}
                  fitAll={allFieldsSelected}
                  initialViewport={fieldMapViewportRef.current}
                  onSelectField={selectField}
                  onBoundaryChange={() => undefined}
                  onViewportChange={rememberFieldMapViewport}
                  editable={false}
                />
              </Suspense>
            </MapErrorBoundary>
            {!activeFields.length && (
              <div className="map-empty-overlay">
                <span className="map-empty-icon"><Map size={24} /></span>
                <strong>Your fields will live here</strong>
                <p>Trace a boundary once, then use it for weather and field records.</p>
                <button type="button" className="button primary" onClick={beginFieldCreation}><Plus size={18} /> Add first field</button>
              </div>
            )}
          </section>

          <aside className="field-side-panel panel-card">
            <div className="section-heading field-list-heading">
              <div><span className="overline">Field list</span><h2>{activeFields.length || 'No'} active</h2></div>
              <button type="button" className="icon-button" aria-label="Add field" onClick={beginFieldCreation}><Plus size={19} /></button>
            </div>
            <div className="field-picker-list">
              {activeFields.length > 0 && (
                <button
                  type="button"
                  className={allFieldsSelected ? 'field-picker-row selected' : 'field-picker-row'}
                  aria-pressed={allFieldsSelected}
                  onClick={() => selectField(ALL_FIELDS_VALUE)}
                >
                  <span className="all-fields-list-icon"><Map size={16} /></span>
                  <span><strong>All fields</strong><small>{activeFields.length} fields · {formatNumber(summary.acres, 1)} acres</small></span>
                  {allFieldsSelected
                    ? <span className="field-selected-indicator"><Check size={14} /><small>Selected</small></span>
                    : <ChevronRight size={17} />}
                </button>
              )}
              {activeFields.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className={field?.id === item.id ? 'field-picker-row selected' : 'field-picker-row'}
                  aria-pressed={field?.id === item.id}
                  onClick={() => selectField(item.id)}
                >
                  <span className="field-color large" style={{ background: item.color }} />
                  <span><strong>{item.name}</strong><small>{formatNumber(getCalculatedFieldAcres(item), 1)} acres</small></span>
                  {field?.id === item.id
                    ? <span className="field-selected-indicator"><Check size={14} /><small>Selected</small></span>
                    : <ChevronRight size={17} />}
                </button>
              ))}
            </div>

            {allFieldsSelected && activeFields.length > 0 && (
              <div className="selected-field-details">
                <div className="selected-field-title">
                  <span className="all-fields-list-icon"><Map size={16} /></span>
                  <div><span className="overline">Selected scope</span><h2>All fields</h2></div>
                </div>
                <div className="field-detail-stats">
                  <div><span>Active fields</span><strong>{summary.fieldCount}</strong></div>
                  <div><span>Managed area</span><strong>{formatNumber(summary.acres, 1)} ac</strong></div>
                  <div><span>Season production</span><strong>{formatNumber(summary.seasonTons, 1)} tons</strong></div>
                  <div><span>Fertility reviews</span><strong>{activeFields.filter((item) => getFieldStats(item, data).fertilizerDue).length}</strong></div>
                </div>
                <p className="last-log">The map is framing every field with a saved location.</p>
              </div>
            )}

            {field && (
              <div className="selected-field-details">
                <div className="selected-field-title">
                  <span className="field-color" style={{ background: field.color }} />
                  <div><span className="overline">Selected field</span><h2>{field.name}</h2></div>
                </div>
                <div className="field-detail-stats">
                  <div><span>Area</span><strong>{formatNumber(getCalculatedFieldAcres(field), 1)} ac</strong></div>
                  <div><span>7-day rain</span><strong>{formatNumber(stats?.latestRain7 ?? 0, 2)} in</strong></div>
                  <div><span>Last harvest</span><strong>{stats?.latestHarvest ? shortMonthDay(stats.latestHarvest.baleDate) : '—'}</strong></div>
                  <div><span>Avg yield</span><strong>{formatNumber(stats?.averageTonsPerAcre ?? 0, 2)} t/ac</strong></div>
                </div>
                {field.notes && <p className="field-note">{field.notes}</p>}
                {!field.boundary.length && (
                  <div className="inline-callout"><AlertCircle size={17} /><span>Add an outline for precise acreage and map-based planning.</span></div>
                )}
                {lastRain && <p className="last-log">Last rain: {formatNumber(lastRain.inches, 2)} in on {formatDate(lastRain.date)}</p>}
                <div className="field-detail-actions">
                  <button type="button" className="button secondary" onClick={() => beginFieldEdit(field)}><Pencil size={17} /> Edit field</button>
                  <button type="button" className="button quiet danger" onClick={() => archiveField(field)}><Trash2 size={17} /> Archive</button>
                </div>
              </div>
            )}
          </aside>
        </div>
      </div>
    );
  }

  function renderFieldWizard() {
    if (!fieldWizard) return null;
    const calculatedAcres = getCalculatedFieldAcres(fieldDraft);
    const validBoundary = isValidFieldBoundary(fieldDraft.boundary);

    return (
      <section ref={fieldWizardDialogRef} className="field-wizard" role="dialog" aria-modal="true" aria-label={fieldWizard.mode === 'create' ? 'Create field' : 'Edit field'}>
        <MapErrorBoundary>
          <Suspense fallback={<MapLoading />}>
            <FieldMap
              fields={mapFields}
              selectedFieldId={fieldDraft.id}
              initialViewport={fieldMapViewportRef.current}
              onSelectField={() => undefined}
              onBoundaryChange={updateFieldBoundary}
              onViewportChange={rememberFieldMapViewport}
              guidedDrawing={fieldWizard.step === 1 && !fieldWizard.manualAcres}
              editable={fieldWizard.step === 1 && !fieldWizard.manualAcres}
            />
          </Suspense>
        </MapErrorBoundary>

        <header className="wizard-topbar">
          <button type="button" autoFocus={fieldWizard.step === 1} className="wizard-close" aria-label="Cancel field setup" onClick={cancelFieldWizard}><X size={20} /></button>
          <div>
            <span>{fieldWizard.mode === 'create' ? 'New field' : `Edit ${fieldDraft.name}`}</span>
            <strong>{fieldWizard.step === 1 ? 'Outline' : 'Details'}</strong>
          </div>
          <span className="step-count">{fieldWizard.step} of 2</span>
        </header>

        <aside className={fieldWizard.step === 1 ? 'field-wizard-sheet drawing-step' : 'field-wizard-sheet details-step'}>
          <div className="sheet-handle" aria-hidden="true" />
          {fieldWizard.step === 1 ? (
            <>
              <div className="wizard-heading">
                <span className="wizard-step-icon"><MapPin size={20} /></span>
                <div>
                  <span className="overline">Step 1 · Outline</span>
                  <h1>Trace the field edge</h1>
                  <p>Tap corners or press and drag along the boundary. Switch to Move when you need to reposition the map.</p>
                </div>
              </div>
              <div className={validBoundary ? 'acreage-live complete' : 'acreage-live'} aria-live="polite">
                <span className="acreage-icon"><Ruler size={20} /></span>
                <span><small>Calculated area</small><strong>{validBoundary ? formatNumber(calculatedAcres, 2) : 'Start drawing'} {validBoundary && <em>acres</em>}</strong></span>
                {validBoundary && <Check size={19} />}
              </div>
              {fieldFormError && <p className="form-error" role="alert">{fieldFormError}</p>}
              <div className="wizard-actions">
                <button type="button" className="button secondary" onClick={chooseManualAcres}>Enter acres instead</button>
                <button type="button" className="button primary" onClick={continueFieldWizard} disabled={!validBoundary}>
                  Boundary done <ArrowRight size={18} />
                </button>
              </div>
            </>
          ) : (
            <form onSubmit={(event) => { event.preventDefault(); saveField(); }}>
              <div className="wizard-heading compact-heading">
                <span className="wizard-step-icon"><Leaf size={20} /></span>
                <div>
                  <span className="overline">Step 2 · Details</span>
                  <h1>Name and save</h1>
                  <p>{fieldWizard.manualAcres ? 'Add a name and acreage now. You can refine the rest later.' : 'Only a name is required. You can refine the rest later.'}</p>
                </div>
              </div>
              <label className="field-label">
                <span>Field name</span>
                <input
                  autoFocus
                  value={fieldDraft.name}
                  placeholder="e.g. North Meadow"
                  aria-invalid={Boolean(fieldFormError && !fieldDraft.name.trim())}
                  onChange={(event) => {
                    setFieldDraft((draft) => ({ ...draft, name: event.target.value }));
                    setFieldFormError('');
                  }}
                />
              </label>
              <div className="review-row">
                <span className="review-icon"><Ruler size={18} /></span>
                <span><small>{fieldWizard.manualAcres ? 'Field area' : 'Calculated area'}</small>
                  {fieldWizard.manualAcres ? (
                    <label className="inline-acre-input"><input type="number" min="0.1" step="0.1" value={fieldDraft.acres || ''} onChange={(event) => setFieldDraft((draft) => ({ ...draft, acres: Number(event.target.value) }))} /><em>acres</em></label>
                  ) : <strong>{formatNumber(calculatedAcres, 2)} acres</strong>}
                </span>
                <button type="button" className="text-action" onClick={() => setFieldWizard({ ...fieldWizard, step: 1, manualAcres: false })}>Edit outline</button>
              </div>
              <fieldset className="color-fieldset">
                <legend>Field color</legend>
                <div className="color-options">
                  {fieldColors.map((color, index) => (
                    <button
                      key={color}
                      type="button"
                      className={fieldDraft.color === color ? 'color-swatch selected' : 'color-swatch'}
                      style={{ background: color }}
                      aria-label={`Color option ${index + 1}`}
                      aria-pressed={fieldDraft.color === color}
                      onClick={() => setFieldDraft((draft) => ({ ...draft, color }))}
                    >
                      {fieldDraft.color === color && <Check size={16} />}
                    </button>
                  ))}
                </div>
              </fieldset>
              <details className="more-options">
                <summary><MoreHorizontal size={18} /> More options</summary>
                <div className="more-options-grid">
                  <label className="field-label"><span>Fertility review interval <small>(days)</small></span><input type="number" min="1" value={fieldDraft.fertilizerIntervalDays} onChange={(event) => setFieldDraft((draft) => ({ ...draft, fertilizerIntervalDays: Number(event.target.value) }))} /></label>
                  <label className="field-label"><span>Notes</span><textarea value={fieldDraft.notes} placeholder="Access notes, wet areas, stand condition…" onChange={(event) => setFieldDraft((draft) => ({ ...draft, notes: event.target.value }))} /></label>
                </div>
              </details>
              {fieldFormError && <p className="form-error" role="alert">{fieldFormError}</p>}
              <div className="wizard-actions sticky-actions">
                <button type="button" className="button secondary" onClick={() => setFieldWizard({ ...fieldWizard, step: 1, manualAcres: false })}><ArrowLeft size={17} /> Back</button>
                <button type="submit" className="button primary"><Save size={18} /> {fieldWizard.mode === 'create' ? 'Save field' : 'Save changes'}</button>
              </div>
            </form>
          )}
        </aside>
      </section>
    );
  }

  function renderWeather() {
    if (allFieldsSelected) return renderAllFieldsWeather();
    const field = selectedSavedField;
    if (!field) {
      return <EmptyPage icon={CloudSun} title="Weather starts with a field" message="Add a field location so we can build a local forecast and drying outlook." action="Add field" onAction={beginFieldCreation} />;
    }
    const weather = weatherByField[field.id];
    const load = weatherLoadByField[field.id];
    const forecast = weather ? forecastWeatherDays(weather) : [];
    const today = forecast[0];
    const best = weather?.windows?.[0];
    const recentRain = getFieldRain(field.id, data.rainLogs).slice(0, 7);
    const loggedRain7 = rainTotalSince(data.rainLogs, field.id, 7);
    const forecastRain = forecast.reduce((sum, day) => sum + day.precipitationInches, 0);
    const WeatherIcon = today ? weatherIconForDay(today) : CloudSun;

    if (!getFieldWeatherPoint(field)) {
      return <EmptyPage icon={MapPin} title={`Add ${field.name}’s location`} message="Outline this field to unlock its forecast and drying outlook." action="Outline field" onAction={() => beginFieldEdit(field, 1)} />;
    }

    if (!weather && load?.status === 'error') {
      return <EmptyPage icon={AlertCircle} title="Forecast unavailable" message="Your field data is safe. Try the weather service again." action="Retry forecast" onAction={retryFieldWeather} />;
    }

    if (!weather) {
      return <WeatherSkeleton field={field} />;
    }

    return (
      <div className="page-stack weather-page">
        <section className="weather-overview">
          <article className="current-weather-card">
            <div className="weather-location"><span className="field-color" style={{ background: field.color }} /><strong>{field.name}</strong><span>Forecast updated {formatWeatherUpdated(weather.updatedAt)}</span></div>
            <div className="current-condition">
              <span className="current-icon"><WeatherIcon size={42} /></span>
              <div><small>Today’s high</small><strong>{today ? `${formatNumber(today.highF, 0)}°` : '—'}</strong><span>{today ? `${formatNumber(today.lowF, 0)}° low · ${formatNumber(today.windMph, 0)} mph wind` : 'Forecast loading'}</span></div>
            </div>
            <p>{today ? weatherSummary(today) : 'Local conditions for this field.'}</p>
          </article>

          <article className="drying-card">
            <span className="overline"><CircleGauge size={16} /> Best upcoming window</span>
            {best ? (
              <>
                <div className="drying-title"><div><h2>{formatWindowRange(best)}</h2><p>{best.label} drying conditions</p></div><ScoreBadge score={best.score} /></div>
                <div className="drying-reasons">
                  <span><CloudRain size={17} /><strong>{formatNumber(best.threeDayRain, 2)} in</strong><small>3-day rain</small></span>
                  <span><Droplets size={17} /><strong>{formatNumber(best.maxRainChance, 0)}%</strong><small>Max chance</small></span>
                  <span><Wind size={17} /><strong>{formatNumber(best.maxWindMph, 0)} mph</strong><small>Max wind</small></span>
                </div>
              </>
            ) : <p>No complete three-day window is available yet.</p>}
          </article>
        </section>

        <section className="panel-card forecast-card">
          <div className="section-heading"><div><span className="overline">7-day outlook</span><h2>Daily forecast</h2></div></div>
          <ForecastStrip days={forecast} />
        </section>

        <section className="weather-detail-grid">
          <article className="panel-card rain-context-card">
            <div className="section-heading">
              <div><span className="overline">Rain context</span><h2>{formatNumber(loggedRain7, 2)} in logged this week</h2></div>
              <button type="button" className="button secondary compact" onClick={() => openComposer('rain')}><Plus size={16} /> Log rain</button>
            </div>
            <RainBars logs={recentRain} />
            <div className="rain-comparison">
              <span><small>Gauge · 7 days</small><strong>{formatNumber(loggedRain7, 2)} in</strong></span>
              <span><small>Forecast · next 7</small><strong>{formatNumber(forecastRain, 2)} in</strong></span>
            </div>
          </article>

          <article className="panel-card window-list-card">
            <div className="section-heading"><div><span className="overline">Mowing outlook</span><h2>Top three-day windows</h2></div></div>
            <div className="window-list">
              {weather.windows.length ? weather.windows.map((window, index) => (
                <div className="window-list-row" key={window.startDate}>
                  <span className="window-rank">{index + 1}</span>
                  <span><strong>{formatWindowRange(window)}</strong><small>{window.label} conditions · {formatNumber(window.threeDayRain, 2)} in rain</small></span>
                  <ScoreBadge score={window.score} small />
                </div>
              )) : <EmptyState icon={CloudSun} title="No complete window" message="Check back as the forecast updates." />}
            </div>
          </article>
        </section>
      </div>
    );
  }

  function renderAllFieldsWeather() {
    if (!activeFields.length) {
      return <EmptyPage icon={CloudSun} title="Weather starts with a field" message="Add a field location so we can build local forecasts and drying outlooks." action="Add field" onAction={beginFieldCreation} />;
    }

    const mappedFields = activeFields.filter((field) => Boolean(getFieldWeatherPoint(field)));
    const unmappedFields = activeFields.filter((field) => !getFieldWeatherPoint(field));
    const updatedWeather = mappedFields.map((field) => weatherByField[field.id]).filter((weather): weather is FieldWeather => Boolean(weather));
    const latestUpdate = updatedWeather.map((weather) => weather.updatedAt).sort().slice(-1)[0];

    return (
      <div className="page-stack weather-page all-fields-weather">
        <section className="panel-card all-weather-heading">
          <span className="all-weather-heading-icon"><CloudSun size={24} /></span>
          <div><span className="overline">Farm-wide outlook</span><h2>Forecast across all fields</h2><p>{mappedFields.length} of {activeFields.length} fields have a saved location.</p></div>
          {latestUpdate && <span>Updated {formatWeatherUpdated(latestUpdate)}</span>}
        </section>

        {mappedFields.length > 0 && (
          <section className="all-field-weather-grid" aria-label="Forecasts by field">
            {mappedFields.map((field) => {
              const weather = weatherByField[field.id];
              const load = weatherLoadByField[field.id];
              const forecast = weather ? forecastWeatherDays(weather) : [];
              const today = forecast[0];
              const best = weather?.windows?.[0];
              const WeatherIcon = today ? weatherIconForDay(today) : CloudSun;

              return (
                <article className="panel-card field-weather-summary-card" key={field.id}>
                  <header className="field-weather-summary-header">
                    <span className="field-color large" style={{ background: field.color }} />
                    <div><span className="overline">Field forecast</span><h2>{field.name}</h2></div>
                    <button type="button" className="text-action" onClick={() => selectField(field.id)}>View full forecast <ChevronRight size={16} /></button>
                  </header>

                  {!weather && load?.status === 'error' ? (
                    <div className="all-weather-state error"><AlertCircle size={24} /><strong>Forecast unavailable</strong><p>Try the farm-wide weather request again.</p><button type="button" className="button secondary compact" onClick={retryFieldWeather}>Retry forecasts</button></div>
                  ) : !weather ? (
                    <div className="all-weather-state" role="status"><span className="shimmer" /><strong>Loading {field.name}</strong><p>Preparing this field’s forecast.</p></div>
                  ) : (
                    <>
                      <div className="field-weather-today">
                        <span className="field-weather-today-icon"><WeatherIcon size={34} /></span>
                        <div className="field-weather-temperature"><small>Today</small><strong>{today ? `${formatNumber(today.highF, 0)}°` : '—'}</strong><span>{today ? `${formatNumber(today.lowF, 0)}° low` : 'Forecast unavailable'}</span></div>
                        <div className="field-weather-today-metrics">
                          <span><Droplets size={17} /><small>Rain</small><strong>{today ? `${formatNumber(today.precipitationProbability, 0)}%` : '—'}</strong></span>
                          <span><Wind size={17} /><small>Wind</small><strong>{today ? `${formatNumber(today.windMph, 0)} mph` : '—'}</strong></span>
                          <span><CircleGauge size={17} /><small>Best window</small><strong>{best ? `${best.score} · ${formatWindowRange(best)}` : 'None'}</strong></span>
                        </div>
                      </div>
                      <CompactForecastStrip days={forecast} />
                    </>
                  )}
                </article>
              );
            })}
          </section>
        )}

        {unmappedFields.length > 0 && (
          <section className="panel-card unmapped-weather-fields">
            <div><span className="overline">Needs a location</span><h2>{unmappedFields.length} {unmappedFields.length === 1 ? 'field is' : 'fields are'} missing a forecast</h2><p>Outline each field to include it in the farm-wide weather request.</p></div>
            <div>{unmappedFields.map((field) => <button type="button" className="button secondary compact" key={field.id} onClick={() => beginFieldEdit(field, 1)}><MapPin size={16} /> Outline {field.name}</button>)}</div>
          </section>
        )}
      </div>
    );
  }

  function renderActivity() {
    const field = selectedSavedField;
    const stats = field ? getFieldStats(field, data) : undefined;
    const scopedEntries = allFieldsSelected
      ? activityEntries
      : field
        ? activityEntries.filter((entry) => entry.fieldId === field.id)
        : [];
    const filtered = activityFilter === 'all'
      ? scopedEntries
      : scopedEntries.filter((entry) => entry.type === activityFilter);

    return (
      <div className="activity-page page-stack">
        <section className="activity-summary-grid">
          <article className="activity-lead panel-card">
            <span className="overline">One place for every farm record</span>
            <h2>Log work while it’s fresh</h2>
            <p>Rain, harvest, fertility, and tasks share one simple timeline, so the next decision has the right context.</p>
            <div className="activity-quick-buttons">
              <button type="button" onClick={() => openComposer('rain')}><span className="action-icon blue"><Droplets size={19} /></span><span><strong>Rain</strong><small>Gauge reading</small></span><Plus size={17} /></button>
              <button type="button" onClick={() => openComposer('harvest')}><span className="action-icon green"><Scissors size={19} /></span><span><strong>Harvest</strong><small>Mow and bale</small></span><Plus size={17} /></button>
              <button type="button" onClick={() => openComposer('fertilizer')}><span className="action-icon amber"><Beaker size={19} /></span><span><strong>Fertilizer</strong><small>Product and rate</small></span><Plus size={17} /></button>
            </div>
          </article>

          <article className="selected-field-snapshot panel-card">
            <div className="snapshot-title">{allFieldsSelected ? <span className="all-fields-list-icon"><Map size={16} /></span> : <span className="field-color large" style={{ background: field?.color }} />}<span><small>Selected scope</small><strong>{allFieldsSelected ? 'All fields' : field?.name ?? 'No field selected'}</strong></span></div>
            {allFieldsSelected ? (
              <div className="snapshot-grid">
                <span><small>Active fields</small><strong>{summary.fieldCount}</strong></span>
                <span><small>Managed area</small><strong>{formatNumber(summary.acres, 1)} acres</strong></span>
                <span><small>Season yield</small><strong>{formatNumber(summary.seasonTons, 1)} tons</strong></span>
                <span><small>Fertility</small><strong>{activeFields.filter((item) => getFieldStats(item, data).fertilizerDue).length} to review</strong></span>
              </div>
            ) : field && stats ? (
              <div className="snapshot-grid">
                <span><small>Latest cut</small><strong>{stats.latestHarvest ? formatDate(stats.latestHarvest.baleDate) : 'Not logged'}</strong></span>
                <span><small>7-day rain</small><strong>{formatNumber(stats.latestRain7, 2)} in</strong></span>
                <span><small>Season yield</small><strong>{formatNumber(stats.totalTons, 1)} tons</strong></span>
                <span><small>Fertility</small><strong className={stats.fertilizerDue ? 'attention-text' : ''}>{stats.fertilizerDue ? 'Review' : 'On track'}</strong></span>
              </div>
            ) : <p>Add a field to start logging activity.</p>}
          </article>
        </section>

        <section className="panel-card activity-timeline-card">
          <div className="activity-toolbar">
            <div><span className="overline">Farm journal</span><h2>Activity timeline</h2></div>
            <div className="segmented-control" role="group" aria-label="Filter activity">
              {(['all', 'rain', 'harvest', 'fertilizer', 'task'] as ActivityFilter[]).map((filter) => (
                <button type="button" key={filter} className={activityFilter === filter ? 'selected' : ''} aria-pressed={activityFilter === filter} onClick={() => setActivityFilter(filter)}>
                  {filter === 'all' ? 'All' : capitalize(filter)}
                </button>
              ))}
            </div>
          </div>
          {filtered.length ? (
            <ActivityList entries={filtered} fieldName={fieldName} onEdit={editActivity} onDelete={deleteActivity} />
          ) : (
            <EmptyState icon={Activity} title="No matching activity" message={allFieldsSelected ? 'Your saved field records will appear in date order.' : `No matching records for ${field?.name ?? 'this field'}.`} action="Quick log" onAction={() => setQuickMenuOpen(true)} />
          )}
        </section>
      </div>
    );
  }
}

function AppNavigation({
  activeScreen,
  farmName,
  summary,
  onNavigate,
  onQuickLog,
}: {
  activeScreen: AppScreen;
  farmName: string;
  summary: ReturnType<typeof getFarmSummary>;
  onNavigate: (screen: AppScreen) => void;
  onQuickLog: () => void;
}) {
  const firstHalf = navItems.slice(0, 2);
  const secondHalf = navItems.slice(2);
  return (
    <>
      <aside className="sidebar">
        <div className="brand-lockup"><span className="brand-icon"><Leaf size={22} /></span><span><strong>Hayfield</strong><small>Field operations</small></span></div>
        <nav className="desktop-nav" aria-label="Primary navigation">
          {navItems.map((item) => <NavButton key={item.id} item={item} active={activeScreen === item.id} onClick={() => onNavigate(item.id)} />)}
        </nav>
        <button type="button" className="sidebar-log-button" onClick={onQuickLog}><Plus size={19} /> Quick log</button>
        <div className="sidebar-spacer" />
        <div className="farm-mini-card">
          <span className="overline">Current farm</span>
          <strong>{farmName}</strong>
          <small>{summary.fieldCount} fields · {formatNumber(summary.acres, 1)} acres</small>
        </div>
        <p className="sidebar-footnote"><HardDrive size={14} /> Works with local data</p>
      </aside>

      <nav className="mobile-nav" aria-label="Primary navigation">
        {firstHalf.map((item) => <NavButton key={item.id} item={item} active={activeScreen === item.id} onClick={() => onNavigate(item.id)} />)}
        <button type="button" className="mobile-log-button" onClick={onQuickLog} aria-label="Open quick log"><Plus size={22} /><span>Log</span></button>
        {secondHalf.map((item) => <NavButton key={item.id} item={item} active={activeScreen === item.id} onClick={() => onNavigate(item.id)} />)}
      </nav>
    </>
  );
}

function NavButton({ item, active, onClick }: { item: typeof navItems[number]; active: boolean; onClick: () => void }) {
  const Icon = item.icon;
  return (
    <button type="button" className={active ? 'nav-button active' : 'nav-button'} onClick={onClick} aria-current={active ? 'page' : undefined}>
      <Icon size={20} />
      <span>{item.label}</span>
    </button>
  );
}

function PageHeader({
  eyebrow,
  title,
  fields,
  selectedFieldId,
  sync,
  onSelectField,
  onAddField,
  onQuickLog,
}: {
  eyebrow: string;
  title: string;
  fields: Field[];
  selectedFieldId?: string;
  sync: { status: SyncStatus; message: string };
  onSelectField: (id: string) => void;
  onAddField: () => void;
  onQuickLog: () => void;
}) {
  return (
    <header className="page-header">
      <div className="mobile-brand"><span className="brand-icon"><Leaf size={19} /></span><strong>Hayfield</strong></div>
      <div className="page-title-group"><span className="overline">{eyebrow}</span><h1>{title}</h1><p>{longDateLabel()}</p></div>
      <div className="page-header-actions">
        {fields.length ? (
          <FieldSwitcher fields={fields} selectedFieldId={selectedFieldId} onSelectField={onSelectField} />
        ) : <button type="button" className="button secondary compact" onClick={onAddField}><Plus size={17} /> Add field</button>}
        <SyncBadge sync={sync} />
        <button type="button" className="button primary header-log" onClick={onQuickLog}><Plus size={18} /> Quick log</button>
      </div>
    </header>
  );
}

function FieldSwitcher({
  fields,
  selectedFieldId,
  onSelectField,
}: {
  fields: Field[];
  selectedFieldId?: string;
  onSelectField: (id: string) => void;
}) {
  const allSelected = selectedFieldId === ALL_FIELDS_VALUE;
  const selectedField = allSelected ? undefined : fields.find((field) => field.id === selectedFieldId) ?? fields[0];

  return (
    <label className="field-switcher">
      <span className={allSelected ? 'field-switcher-swatch all-fields' : 'field-switcher-swatch'} style={{ background: selectedField?.color }} aria-hidden="true">
        {allSelected ? <Map size={16} /> : <Check size={15} />}
      </span>
      <span className="field-switcher-copy">
        <span>{allSelected ? 'Selected scope' : 'Selected field'}</span>
        <select
          value={allSelected ? ALL_FIELDS_VALUE : selectedField?.id ?? ''}
          onChange={(event) => onSelectField(event.target.value)}
          aria-label="Selected field"
        >
          <option value={ALL_FIELDS_VALUE}>All fields</option>
          {fields.map((field) => <option key={field.id} value={field.id}>{field.name}</option>)}
        </select>
      </span>
      <ChevronDown className="field-switcher-chevron" size={17} aria-hidden="true" />
    </label>
  );
}

function SyncBadge({ sync }: { sync: { status: SyncStatus; message: string } }) {
  return <span className={`sync-badge ${sync.status}`} role="status" aria-live="polite" title={sync.message}><i /> <span>{sync.message}</span></span>;
}

function QuickAction({ icon: Icon, label, detail, tone, onClick }: { icon: LucideIcon; label: string; detail: string; tone: string; onClick: () => void }) {
  return <button type="button" onClick={onClick}><span className={`action-icon ${tone}`}><Icon size={19} /></span><span><strong>{label}</strong><small>{detail}</small></span><ChevronRight size={17} /></button>;
}

function SummaryMetric({ label, value, unit, detail }: { label: string; value: string; unit: string; detail: string }) {
  return <article><span>{label}</span><strong>{value} <em>{unit}</em></strong><small>{detail}</small></article>;
}

function QuickActionMenu({ onClose, onChooseLog }: { onClose: () => void; onChooseLog: (type: LogType) => void }) {
  const dialogRef = useFocusTrap<HTMLElement>(true);
  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section ref={dialogRef} className="quick-menu" role="dialog" aria-modal="true" aria-labelledby="quick-menu-title">
        <header><div><span className="overline">Quick action</span><h2 id="quick-menu-title">What would you like to record?</h2></div><button type="button" className="icon-button" aria-label="Close quick actions" onClick={onClose}><X size={19} /></button></header>
        <div className="quick-menu-grid">
          <button type="button" autoFocus onClick={() => onChooseLog('rain')}><span className="action-icon blue"><Droplets size={22} /></span><span><strong>Log rain</strong><small>Add a gauge reading</small></span><ChevronRight size={18} /></button>
          <button type="button" onClick={() => onChooseLog('harvest')}><span className="action-icon green"><Scissors size={22} /></span><span><strong>Log harvest</strong><small>Record mowing and bales</small></span><ChevronRight size={18} /></button>
          <button type="button" onClick={() => onChooseLog('fertilizer')}><span className="action-icon amber"><Beaker size={22} /></span><span><strong>Log fertilizer</strong><small>Save product and rate</small></span><ChevronRight size={18} /></button>
          <button type="button" onClick={() => onChooseLog('task')}><span className="action-icon neutral"><ListTodo size={22} /></span><span><strong>Add task</strong><small>Create a farm reminder</small></span><ChevronRight size={18} /></button>
        </div>
      </section>
    </div>
  );
}

type RainDraft = { fieldId: string; date: string; inches: string; source: RainLog['source']; notes: string };
type HarvestDraft = { fieldId: string; mowDate: string; baleDate: string; baleCount: string; avgBaleWeightLb: string; notes: string };
type FertilizerDraft = { fieldId: string; date: string; product: string; rate: string; cost: string; notes: string };
type TaskDraft = { name: string; description: string; dueDate: string };

function LogComposer({
  type,
  fields,
  isEditing,
  rainDraft,
  harvestDraft,
  fertilizerDraft,
  taskDraft,
  error,
  showDetails,
  onSetRainDraft,
  onSetHarvestDraft,
  onSetFertilizerDraft,
  onSetTaskDraft,
  onToggleDetails,
  onClose,
  onSaveRain,
  onSaveHarvest,
  onSaveFertilizer,
  onSaveTask,
}: {
  type: LogType;
  fields: Field[];
  isEditing: boolean;
  rainDraft: RainDraft;
  harvestDraft: HarvestDraft;
  fertilizerDraft: FertilizerDraft;
  taskDraft: TaskDraft;
  error: string;
  showDetails: boolean;
  onSetRainDraft: React.Dispatch<React.SetStateAction<RainDraft>>;
  onSetHarvestDraft: React.Dispatch<React.SetStateAction<HarvestDraft>>;
  onSetFertilizerDraft: React.Dispatch<React.SetStateAction<FertilizerDraft>>;
  onSetTaskDraft: React.Dispatch<React.SetStateAction<TaskDraft>>;
  onToggleDetails: () => void;
  onClose: () => void;
  onSaveRain: (event: FormEvent) => void;
  onSaveHarvest: (event: FormEvent) => void;
  onSaveFertilizer: (event: FormEvent) => void;
  onSaveTask: (event: FormEvent) => void;
}) {
  const dialogRef = useFocusTrap<HTMLElement>(true);
  const meta: Record<LogType, { title: string; eyebrow: string; icon: LucideIcon }> = {
    rain: { title: 'Log rain', eyebrow: 'Gauge reading', icon: Droplets },
    harvest: { title: 'Log harvest', eyebrow: 'Mow and bale', icon: Scissors },
    fertilizer: { title: 'Log fertilizer', eyebrow: 'Field application', icon: Beaker },
    task: { title: 'Add task', eyebrow: 'Farm reminder', icon: ListTodo },
  };
  const current = meta[type];
  const Icon = current.icon;
  const composerTitle = isEditing ? `Edit ${type}` : current.title;
  const estimatedTons = (Number(harvestDraft.baleCount || 0) * Number(harvestDraft.avgBaleWeightLb || 0)) / 2000;

  return (
    <div className="modal-backdrop composer-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section ref={dialogRef} className="log-composer" role="dialog" aria-modal="true" aria-labelledby="composer-title">
        <header className="composer-header"><span className={`composer-icon ${type}`}><Icon size={22} /></span><div><span className="overline">{isEditing ? 'Update saved record' : current.eyebrow}</span><h2 id="composer-title">{composerTitle}</h2></div><button type="button" className="icon-button" aria-label="Close form" onClick={onClose}><X size={19} /></button></header>

        {type === 'rain' && (
          <form onSubmit={onSaveRain}>
            <div className="composer-grid">
              <FieldSelect fields={fields} value={rainDraft.fieldId} includeAll={!isEditing} onChange={(fieldId) => onSetRainDraft((draft) => ({ ...draft, fieldId }))} />
              <label className="field-label"><span>Date</span><input required type="date" value={rainDraft.date} onChange={(event) => onSetRainDraft((draft) => ({ ...draft, date: event.target.value }))} /></label>
              <label className="field-label amount-field"><span>Rain amount</span><span className="input-with-unit"><input autoFocus type="number" min="0.01" step="0.01" inputMode="decimal" placeholder="0.00" value={rainDraft.inches} onChange={(event) => onSetRainDraft((draft) => ({ ...draft, inches: event.target.value }))} /><em>inches</em></span></label>
            </div>
            <button type="button" className="more-details-button" onClick={onToggleDetails}><MoreHorizontal size={17} /> {showDetails ? 'Hide details' : 'More details'}</button>
            {showDetails && <div className="composer-grid optional-grid"><label className="field-label"><span>Source</span><select value={rainDraft.source} onChange={(event) => onSetRainDraft((draft) => ({ ...draft, source: event.target.value as RainLog['source'] }))}><option value="gauge">Rain gauge</option><option value="manual">Estimate</option><option value="weather">Weather service</option></select></label><label className="field-label full"><span>Notes</span><textarea value={rainDraft.notes} onChange={(event) => onSetRainDraft((draft) => ({ ...draft, notes: event.target.value }))} /></label></div>}
            <ComposerFooter error={error} onClose={onClose} label={isEditing ? 'Save changes' : rainDraft.fieldId === ALL_FIELDS_VALUE ? 'Log for all fields' : 'Save rain'} />
          </form>
        )}

        {type === 'harvest' && (
          <form onSubmit={onSaveHarvest}>
            <div className="composer-grid">
              <FieldSelect fields={fields} value={harvestDraft.fieldId} onChange={(fieldId) => onSetHarvestDraft((draft) => ({ ...draft, fieldId }))} />
              <label className="field-label"><span>Mow date</span><input required type="date" value={harvestDraft.mowDate} onChange={(event) => onSetHarvestDraft((draft) => ({ ...draft, mowDate: event.target.value }))} /></label>
              <label className="field-label"><span>Bale date</span><input required type="date" value={harvestDraft.baleDate} onChange={(event) => onSetHarvestDraft((draft) => ({ ...draft, baleDate: event.target.value }))} /></label>
              <label className="field-label"><span>Bale count</span><input autoFocus type="number" min="1" inputMode="numeric" placeholder="0" value={harvestDraft.baleCount} onChange={(event) => onSetHarvestDraft((draft) => ({ ...draft, baleCount: event.target.value }))} /></label>
              <label className="field-label"><span>Average bale weight</span><span className="input-with-unit"><input type="number" min="1" inputMode="numeric" value={harvestDraft.avgBaleWeightLb} onChange={(event) => onSetHarvestDraft((draft) => ({ ...draft, avgBaleWeightLb: event.target.value }))} /><em>lb</em></span></label>
              <div className="calculated-total"><span>Calculated production</span><strong>{formatNumber(estimatedTons, 2)} tons</strong><small>Based on bale count × average weight</small></div>
            </div>
            <button type="button" className="more-details-button" onClick={onToggleDetails}><MoreHorizontal size={17} /> {showDetails ? 'Hide notes' : 'Add notes'}</button>
            {showDetails && <div className="composer-grid optional-grid"><label className="field-label full"><span>Notes</span><textarea value={harvestDraft.notes} onChange={(event) => onSetHarvestDraft((draft) => ({ ...draft, notes: event.target.value }))} /></label></div>}
            <ComposerFooter error={error} onClose={onClose} label={isEditing ? 'Save changes' : 'Save harvest'} />
          </form>
        )}

        {type === 'fertilizer' && (
          <form onSubmit={onSaveFertilizer}>
            <div className="composer-grid">
              <FieldSelect fields={fields} value={fertilizerDraft.fieldId} onChange={(fieldId) => onSetFertilizerDraft((draft) => ({ ...draft, fieldId }))} />
              <label className="field-label"><span>Date</span><input required type="date" value={fertilizerDraft.date} onChange={(event) => onSetFertilizerDraft((draft) => ({ ...draft, date: event.target.value }))} /></label>
              <label className="field-label"><span>Product</span><input autoFocus placeholder="e.g. 19-19-19" value={fertilizerDraft.product} onChange={(event) => onSetFertilizerDraft((draft) => ({ ...draft, product: event.target.value }))} /></label>
              <label className="field-label"><span>Application rate</span><input placeholder="e.g. 200 lb/ac" value={fertilizerDraft.rate} onChange={(event) => onSetFertilizerDraft((draft) => ({ ...draft, rate: event.target.value }))} /></label>
            </div>
            <button type="button" className="more-details-button" onClick={onToggleDetails}><MoreHorizontal size={17} /> {showDetails ? 'Hide details' : 'More details'}</button>
            {showDetails && <div className="composer-grid optional-grid"><label className="field-label"><span>Total cost</span><span className="input-with-prefix"><em>$</em><input type="number" min="0" step="0.01" inputMode="decimal" value={fertilizerDraft.cost} onChange={(event) => onSetFertilizerDraft((draft) => ({ ...draft, cost: event.target.value }))} /></span></label><label className="field-label full"><span>Notes</span><textarea value={fertilizerDraft.notes} onChange={(event) => onSetFertilizerDraft((draft) => ({ ...draft, notes: event.target.value }))} /></label></div>}
            <ComposerFooter error={error} onClose={onClose} label={isEditing ? 'Save changes' : 'Save application'} />
          </form>
        )}

        {type === 'task' && (
          <form onSubmit={onSaveTask}>
            <div className="composer-grid">
              <label className="field-label full"><span>Task name</span><input autoFocus required placeholder="What needs to be done?" value={taskDraft.name} onChange={(event) => onSetTaskDraft((draft) => ({ ...draft, name: event.target.value }))} /></label>
              <label className="field-label full"><span>Description <small>Optional</small></span><textarea placeholder="Add useful details" value={taskDraft.description} onChange={(event) => onSetTaskDraft((draft) => ({ ...draft, description: event.target.value }))} /></label>
              <label className="field-label"><span>Due date <small>Optional</small></span><input type="date" value={taskDraft.dueDate} onChange={(event) => onSetTaskDraft((draft) => ({ ...draft, dueDate: event.target.value }))} /></label>
            </div>
            <ComposerFooter error={error} onClose={onClose} label={isEditing ? 'Save changes' : 'Add task'} />
          </form>
        )}
      </section>
    </div>
  );
}

function ComposerFooter({ error, onClose, label }: { error: string; onClose: () => void; label: string }) {
  return <footer className="composer-footer">{error && <p className="form-error" role="alert">{error}</p>}<div><button type="button" className="button secondary" onClick={onClose}>Cancel</button><button type="submit" className="button primary"><Save size={17} /> {label}</button></div></footer>;
}

function FieldSelect({ fields, value, onChange, includeAll = false }: { fields: Field[]; value: string; onChange: (fieldId: string) => void; includeAll?: boolean }) {
  return <label className="field-label"><span>Field</span><select value={value} onChange={(event) => onChange(event.target.value)}>{includeAll && <option value={ALL_FIELDS_VALUE}>All fields</option>}{fields.map((field) => <option value={field.id} key={field.id}>{field.name}</option>)}</select></label>;
}

function ActivityList({ entries, fieldName, compact = false, onEdit, onDelete }: { entries: ActivityEntry[]; fieldName: (id: string) => string; compact?: boolean; onEdit?: (entry: ActivityEntry) => void; onDelete?: (entry: ActivityEntry) => void }) {
  return <div className={compact ? 'activity-list compact' : 'activity-list'}>{entries.map((entry) => {
    const Icon = entry.type === 'rain' ? Droplets : entry.type === 'harvest' ? Scissors : entry.type === 'fertilizer' ? Beaker : ListTodo;
    return <div className="activity-row" key={`${entry.type}-${entry.id}`}><span className={`activity-icon ${entry.type}`}><Icon size={18} /></span><span className="activity-copy"><strong>{entry.title}</strong><small>{entry.fieldId ? `${fieldName(entry.fieldId)} · ` : ''}{entry.detail}</small></span><time dateTime={entry.date}>{compact ? shortMonthDay(entry.date) : formatDate(entry.date)}</time>{(onEdit || onDelete) && <span className="activity-row-actions">{onEdit && <button type="button" className="edit-action" aria-label={`Edit ${entry.title}`} onClick={() => onEdit(entry)}><Pencil size={16} /></button>}{onDelete && <button type="button" className="delete-action" aria-label={`Delete ${entry.title}`} onClick={() => onDelete(entry)}><Trash2 size={17} /></button>}</span>}</div>;
  })}</div>;
}

function ForecastStrip({ days }: { days: WeatherDay[] }) {
  return <div className="forecast-strip" aria-label="Seven day weather forecast">{days.map((day, index) => {
    const Icon = weatherIconForDay(day);
    const rainy = day.precipitationInches >= 0.15 || day.precipitationProbability >= 55;
    const className = ['forecast-day', index === 0 ? 'today' : '', rainy ? 'rainy' : ''].filter(Boolean).join(' ');
    return (
      <article className={className} key={day.date}>
        <header className="forecast-day-heading">
          <strong>{index === 0 ? 'Today' : weekdayLabel(day.date)}</strong>
          <time dateTime={day.date}>{shortMonthDay(day.date)}</time>
        </header>
        <span className="forecast-icon" aria-hidden="true"><Icon size={30} /></span>
        <div className="forecast-temperatures">
          <strong>{formatNumber(day.highF, 0)}°</strong>
          <span><em>{formatNumber(day.lowF, 0)}°</em> low</span>
        </div>
        <footer className="forecast-metrics">
          <span><Droplets size={17} /><span><small>Rain</small><strong>{formatNumber(day.precipitationProbability, 0)}%</strong></span></span>
          <span><Wind size={17} /><span><small>Wind</small><strong>{formatNumber(day.windMph, 0)} mph</strong></span></span>
        </footer>
      </article>
    );
  })}</div>;
}

function CompactForecastStrip({ days }: { days: WeatherDay[] }) {
  return (
    <div className="compact-forecast-strip" aria-label="Seven day field forecast">
      {days.map((day, index) => {
        const Icon = weatherIconForDay(day);
        const rainy = day.precipitationInches >= 0.15 || day.precipitationProbability >= 55;
        return (
          <article className={`compact-forecast-day${index === 0 ? ' today' : ''}${rainy ? ' rainy' : ''}`} key={day.date}>
            <strong>{index === 0 ? 'Today' : weekdayLabel(day.date)}</strong>
            <Icon size={21} aria-hidden="true" />
            <span>{formatNumber(day.highF, 0)}° <small>{formatNumber(day.lowF, 0)}°</small></span>
            <em><Droplets size={12} /> {formatNumber(day.precipitationProbability, 0)}%</em>
          </article>
        );
      })}
    </div>
  );
}

function RainBars({ logs }: { logs: RainLog[] }) {
  const ordered = [...logs].reverse();
  const max = Math.max(0.1, ...ordered.map((log) => log.inches));
  if (!ordered.length) return <div className="rain-bars-empty"><Droplets size={22} /><span>No gauge readings yet</span></div>;
  return <div className="rain-bars" aria-label="Recent rain readings">{ordered.map((log) => <div key={log.id}><span>{formatNumber(log.inches, 2)}</span><i style={{ height: `${Math.max(8, (log.inches / max) * 82)}px` }} /><small>{shortMonthDay(log.date)}</small></div>)}</div>;
}

function ScoreBadge({ score, small = false }: { score: number; small?: boolean }) {
  return <span className={small ? 'score-badge small' : 'score-badge'}><strong>{score}</strong><small>{small ? 'score' : 'drying score'}</small></span>;
}

function EmptyState({ icon: Icon, title, message, action, onAction }: { icon: LucideIcon; title: string; message: string; action?: string; onAction?: () => void }) {
  return <div className="empty-state"><span><Icon size={23} /></span><strong>{title}</strong><p>{message}</p>{action && onAction && <button type="button" className="button secondary compact" onClick={onAction}>{action}</button>}</div>;
}

function EmptyPage({ icon: Icon, title, message, action, onAction }: { icon: LucideIcon; title: string; message: string; action: string; onAction: () => void }) {
  return <section className="empty-page"><span><Icon size={32} /></span><h2>{title}</h2><p>{message}</p><button type="button" className="button primary" onClick={onAction}>{action}</button></section>;
}

function WeatherSkeleton({ field }: { field: Field }) {
  return <div className="weather-skeleton" aria-busy="true"><div className="skeleton-heading"><span className="field-color" style={{ background: field.color }} /><span>Loading {field.name} forecast…</span></div><div className="skeleton-hero shimmer" /><div className="skeleton-days">{Array.from({ length: 7 }, (_, index) => <span className="shimmer" key={index} />)}</div></div>;
}

function MapLoading() {
  return <div className="map-loading" role="status"><span className="map-loading-mark"><Map size={24} /></span><strong>Preparing the field map…</strong></div>;
}

class MapErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Field map could not be displayed', error, info);
  }

  render() {
    if (this.state.failed) {
      return (
        <div className="map-error" role="alert">
          <span className="map-loading-mark"><AlertCircle size={24} /></span>
          <strong>The field map needs a refresh</strong>
          <p>Your saved field data is still safe.</p>
          <button type="button" className="button secondary compact" onClick={() => window.location.reload()}>Reload map</button>
        </div>
      );
    }
    return this.props.children;
  }
}

function buildActivityEntries(data: FarmData): ActivityEntry[] {
  return [
    ...data.rainLogs.map((log) => ({ id: log.id, type: 'rain' as const, fieldId: log.fieldId, date: log.date, title: `${formatNumber(log.inches, 2)} in rain`, detail: rainSourceLabel(log.source) })),
    ...data.harvests.map((harvest) => ({ id: harvest.id, type: 'harvest' as const, fieldId: harvest.fieldId, date: harvest.baleDate, title: `${formatNumber(harvestTons(harvest), 1)} ton harvest`, detail: `${formatNumber(harvest.baleCount, 0)} bales` })),
    ...data.fertilizerLogs.map((log) => ({ id: log.id, type: 'fertilizer' as const, fieldId: log.fieldId, date: log.date, title: log.product || 'Fertilizer applied', detail: log.rate || 'Rate not recorded' })),
    ...data.tasks.map((task) => ({ id: task.id, type: 'task' as const, date: task.dueDate || task.createdAt.slice(0, 10), title: task.name, detail: task.description || (task.dueDate ? 'Task due' : 'No due date') })),
  ].sort((a, b) => b.date.localeCompare(a.date));
}

function getGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

function longDateLabel() {
  return new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' }).format(new Date());
}

function addDaysISO(value: string, days: number) {
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return value;
  date.setDate(date.getDate() + days);
  return todayISO(date);
}

function formatWindowRange(window: MowWindow) {
  return `${shortMonthDay(window.startDate)} – ${shortMonthDay(addDaysISO(window.startDate, 2))}`;
}

function shortMonthDay(value: string) {
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return 'Date not set';
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date);
}

function weekdayLabel(value: string) {
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(date);
}

function formatWeatherUpdated(value: string) {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(value));
}

function weatherIconForDay(day: WeatherDay) {
  if (day.precipitationInches >= 0.15 || day.precipitationProbability >= 55) return CloudRain;
  if (day.precipitationProbability >= 25) return CloudSun;
  if (day.windMph >= 20) return Cloud;
  return CloudSun;
}

function weatherSummary(day: WeatherDay) {
  if (day.precipitationProbability >= 60) return `Rain is likely today, with ${formatNumber(day.precipitationInches, 2)} inches forecast.`;
  if (day.windMph >= 20) return `Dry but breezy, with winds reaching ${formatNumber(day.windMph, 0)} mph.`;
  if (day.precipitationProbability <= 20) return 'A mostly dry day with favorable field conditions.';
  return 'Mixed conditions with a chance of a passing shower.';
}

function forecastWeatherDays(weather: FieldWeather) {
  return weather.days.slice(-7);
}

function rainSourceLabel(source: RainLog['source']) {
  return source === 'gauge' ? 'Rain gauge' : source === 'weather' ? 'Weather service' : 'Manual estimate';
}

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function mergeRecordSets<T extends { id: string; updatedAt: string; createdAt: string }>(local: T[], remote: T[]) {
  const merged = new globalThis.Map<string, T>();
  remote.forEach((record) => {
    if (record.id) merged.set(record.id, record);
  });
  local.forEach((record) => {
    const remoteRecord = merged.get(record.id);
    if (!remoteRecord || (record.updatedAt || record.createdAt || '') >= (remoteRecord.updatedAt || remoteRecord.createdAt || '')) {
      merged.set(record.id, record);
    }
  });
  return Array.from(merged.values());
}

function isValidDateInput(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00`);
  return !Number.isNaN(date.getTime()) && todayISO(date) === value;
}

function isValidFieldBoundary(boundary: LatLngPoint[]) {
  return boundary.length >= 3 && calculatePolygonAcres(boundary) >= 0.01 && !hasSelfIntersection(boundary);
}

function hasSelfIntersection(points: LatLngPoint[]) {
  for (let first = 0; first < points.length; first += 1) {
    const firstNext = (first + 1) % points.length;
    for (let second = first + 1; second < points.length; second += 1) {
      const secondNext = (second + 1) % points.length;
      const adjacent = first === second || firstNext === second || secondNext === first;
      if (adjacent || (first === 0 && secondNext === 0)) continue;
      if (segmentsIntersect(points[first], points[firstNext], points[second], points[secondNext])) {
        return true;
      }
    }
  }
  return false;
}

function segmentsIntersect(a: LatLngPoint, b: LatLngPoint, c: LatLngPoint, d: LatLngPoint) {
  const orientation = (p: LatLngPoint, q: LatLngPoint, r: LatLngPoint) =>
    Math.sign((q.lng - p.lng) * (r.lat - p.lat) - (q.lat - p.lat) * (r.lng - p.lng));
  const first = orientation(a, b, c);
  const second = orientation(a, b, d);
  const third = orientation(c, d, a);
  const fourth = orientation(c, d, b);
  return first !== second && third !== fourth;
}

export default App;
