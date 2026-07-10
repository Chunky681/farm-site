import { type FormEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import mapboxgl, { type GeoJSONSource } from 'mapbox-gl';
import type { Feature, FeatureCollection } from 'geojson';
import { Hand, PencilLine, RotateCcw, Search, Trash2, Undo2 } from 'lucide-react';
import {
  formatNumber,
  getCalculatedFieldAcres,
  getFieldWeatherPoint,
} from '../lib/calculations';
import type { Field, LatLngPoint } from '../types';

type FieldMapProps = {
  fields: Field[];
  selectedFieldId?: string;
  fitAll?: boolean;
  initialViewport?: FieldMapViewport;
  guidedDrawing?: boolean;
  editable?: boolean;
  onSelectField: (fieldId: string) => void;
  onBoundaryChange: (fieldId: string, boundary: LatLngPoint[], holes?: LatLngPoint[][]) => void;
  onViewportChange?: (viewport: FieldMapViewport) => void;
};

export type FieldMapViewport = {
  center: LatLngPoint;
  zoom: number;
  bearing: number;
  pitch: number;
};

type EditMode = 'pan' | 'draw';

const MAPBOX_ACCESS_TOKEN = import.meta.env.VITE_MAPBOX_ACCESS_TOKEN as string | undefined;
const DEFAULT_CENTER: LatLngPoint = { lat: 39.8283, lng: -98.5795 };
const TRACE_SAMPLE_DISTANCE_PX = 18;
const TRACE_SIMPLIFY_TOLERANCE_PX = 9;
const TRACE_MAX_NODES = 34;
const TRACE_HOLE_CLOSE_DISTANCE_PX = 72;
const MIN_GEOCODE_INTERVAL_MS = 1100;
const FIELD_SOURCE_ID = 'field-polygons';
const INCOMPLETE_SOURCE_ID = 'field-incomplete-lines';
const HOLE_SOURCE_ID = 'field-hole-polygons';
const TRACE_SOURCE_ID = 'field-trace-line';
const FIELD_FILL_LAYER_ID = 'field-polygons-fill';
const FIELD_LINE_LAYER_ID = 'field-polygons-line';
const INCOMPLETE_LAYER_ID = 'field-incomplete-lines-layer';
const HOLE_FILL_LAYER_ID = 'field-hole-polygons-fill';
const HOLE_LINE_LAYER_ID = 'field-hole-polygons-line';
const TRACE_LAYER_ID = 'field-trace-line-layer';

type PixelPoint = {
  x: number;
  y: number;
};

type TracePoint = {
  latLng: LatLngPoint;
  pixel: PixelPoint;
};

type ActiveTrace = {
  fieldId: string;
  pointerId: number;
  points: TracePoint[];
  moved: boolean;
};

type ActiveVertexDrag = {
  fieldId: string;
  ring: 'outer' | 'hole';
  holeIndex?: number;
  index: number;
  marker: mapboxgl.Marker;
  startPixel: PixelPoint;
  moved: boolean;
};

type MapboxGeocodeFeature = {
  place_name?: string;
  text?: string;
  center?: [number, number];
  bbox?: [number, number, number, number];
  geometry?: {
    coordinates?: [number, number];
  };
};

type MapboxGeocodeResponse = {
  features?: MapboxGeocodeFeature[];
};

type SelectedPoint =
  | { ring: 'outer'; index: number }
  | { ring: 'hole'; holeIndex: number; index: number };

export function FieldMap({
  fields,
  selectedFieldId,
  fitAll = false,
  initialViewport,
  guidedDrawing = false,
  editable = true,
  onSelectField,
  onBoundaryChange,
  onViewportChange,
}: FieldMapProps) {
  const selectedField = fields.find((field) => field.id === selectedFieldId);
  const initialSelectedPoint = selectedField ? getFieldWeatherPoint(selectedField) : undefined;
  const allFieldsViewKey = fitAll ? getAllFieldsViewKey(fields) : undefined;
  const initialAllBounds = fitAll ? getBoundsForFields(fields) : undefined;
  const initialViewKey = fitAll ? allFieldsViewKey : selectedFieldId;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const markersRef = useRef<mapboxgl.Marker[]>([]);
  const popupRef = useRef<mapboxgl.Popup | null>(null);
  const activeTraceRef = useRef<ActiveTrace | null>(null);
  const activeVertexDragRef = useRef<ActiveVertexDrag | null>(null);
  const suppressVertexClickRef = useRef(false);
  const lastCenteredFieldIdRef = useRef<string | undefined>(
    initialViewport || initialSelectedPoint || initialAllBounds ? initialViewKey : undefined,
  );
  const lastGeocodeAtRef = useRef(0);
  const wasGuidedDrawingRef = useRef(false);
  const [mapReadyKey, setMapReadyKey] = useState(0);
  const [editMode, setEditMode] = useState<EditMode>('pan');
  const [isTracing, setIsTracing] = useState(false);
  const [selectedPoint, setSelectedPoint] = useState<SelectedPoint | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchStatus, setSearchStatus] = useState('');
  const activeEditMode: EditMode = editable ? editMode : 'pan';
  const latestRef = useRef({
    fields,
    selectedFieldId,
    editMode: activeEditMode,
    editable,
    onBoundaryChange,
    onSelectField,
  });

  latestRef.current = {
    fields,
    selectedFieldId,
    editMode: activeEditMode,
    editable,
    onBoundaryChange,
    onSelectField,
  };

  const center = useMemo<LatLngPoint>(() => {
    const centered = (selectedField && getFieldWeatherPoint(selectedField))
      ?? fields.map(getFieldWeatherPoint).find(Boolean);
    return centered ?? DEFAULT_CENTER;
  }, [fields, selectedField]);

  useEffect(() => {
    setSelectedPoint(null);
  }, [selectedFieldId]);

  useEffect(() => {
    const wasGuidedDrawing = wasGuidedDrawingRef.current;
    wasGuidedDrawingRef.current = guidedDrawing;

    if (!editable) {
      setEditMode('pan');
      setSelectedPoint(null);

      const map = mapRef.current;
      if (map && activeTraceRef.current) {
        finishTrace(map.getCanvasContainer());
      }
      if (activeVertexDragRef.current) {
        finishVertexDrag();
      }
      return;
    }

    if (guidedDrawing) {
      setEditMode('draw');
    } else if (wasGuidedDrawing) {
      setEditMode('pan');
    }
  }, [editable, guidedDrawing]);

  useEffect(() => {
    if (editMode === 'pan') {
      setSelectedPoint(null);
    }
  }, [editMode]);

  useLayoutEffect(() => {
    const map = mapRef.current;
    const viewKey = fitAll ? allFieldsViewKey : selectedField?.id;
    if (!map || !viewKey || lastCenteredFieldIdRef.current === viewKey) return;
    if (activeTraceRef.current || activeVertexDragRef.current) return;

    if (fitAll) {
      const bounds = getBoundsForFields(fields);
      lastCenteredFieldIdRef.current = viewKey;
      if (bounds) {
        fitMapBounds(map, bounds, 15, 86);
      }
      return;
    }

    if (!selectedField) return;

    const weatherPoint = getFieldWeatherPoint(selectedField);
    if (!weatherPoint) return;

    lastCenteredFieldIdRef.current = selectedField.id;

    if (selectedField.boundary.length >= 3) {
      const bounds = getBoundsForPoints(selectedField.boundary);
      if (bounds) {
        fitMapBounds(map, bounds, 17, 84);
        return;
      }
    }

    jumpToPoint(map, weatherPoint, Math.max(map.getZoom(), 15));
  }, [allFieldsViewKey, fields, fitAll, mapReadyKey, selectedField]);

  useEffect(() => {
    if (
      selectedField &&
      selectedPoint?.ring === 'outer' &&
      selectedPoint.index >= selectedField.boundary.length
    ) {
      setSelectedPoint(null);
    }

    if (
      selectedField &&
      selectedPoint?.ring === 'hole' &&
      (!selectedField.holes?.[selectedPoint.holeIndex] ||
        selectedPoint.index >= selectedField.holes[selectedPoint.holeIndex].length)
    ) {
      setSelectedPoint(null);
    }
  }, [selectedField, selectedPoint]);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    if (!MAPBOX_ACCESS_TOKEN) {
      setSearchStatus('Mapbox token missing');
      return;
    }

    mapboxgl.accessToken = MAPBOX_ACCESS_TOKEN;

    const initialBounds = !initialViewport
      ? fitAll
        ? initialAllBounds
        : selectedField && selectedField.boundary.length >= 3
          ? getBoundsForPoints(selectedField.boundary)
          : undefined
      : undefined;

    const map = new mapboxgl.Map({
      accessToken: MAPBOX_ACCESS_TOKEN,
      container: containerRef.current,
      style: 'mapbox://styles/mapbox/satellite-streets-v12',
      ...(initialBounds
        ? {
            bounds: initialBounds,
            fitBoundsOptions: { maxZoom: fitAll ? 15 : 17, padding: fitAll ? 86 : 84, duration: 0 },
          }
        : {
            center: toLngLat(initialViewport?.center ?? center),
            zoom: initialViewport?.zoom ?? (initialSelectedPoint ? 15 : fields.length ? 13 : 4),
            bearing: initialViewport?.bearing ?? 0,
            pitch: initialViewport?.pitch ?? 0,
          }),
      attributionControl: true,
    });

    map.doubleClickZoom.disable();
    map.addControl(
      new mapboxgl.NavigationControl({
        showCompass: false,
        visualizePitch: false,
      }),
      'top-right',
    );

    const popup = new mapboxgl.Popup({
      closeButton: false,
      closeOnClick: false,
      offset: 12,
      className: 'field-map-popup',
    });
    popupRef.current = popup;
    let disposed = false;

    const container = map.getCanvasContainer();
    container.addEventListener('pointerdown', handlePointerDown);
    container.addEventListener('pointermove', handlePointerMove);
    container.addEventListener('pointerup', handlePointerUp);
    container.addEventListener('pointercancel', cancelTrace);

    function handleLayerClick(event: mapboxgl.MapMouseEvent) {
      const properties = getLayerFeatureProperties(event);
      const fieldId = properties?.id;
      if (typeof fieldId === 'string') {
        latestRef.current.onSelectField(fieldId);
      }
    }

    function showFieldPopup(event: mapboxgl.MapMouseEvent) {
      map.getCanvas().style.cursor = 'pointer';
      const properties = getLayerFeatureProperties(event);
      const name = properties?.name;
      const acres = properties?.acres;
      if (typeof name === 'string') {
        const acresText = typeof acres === 'number' ? ` - ${formatNumber(acres, 2)} ac` : '';
        popup.setLngLat(event.lngLat).setHTML(escapeHtml(`${name}${acresText}`)).addTo(map);
      }
    }

    function hideFieldPopup() {
      map.getCanvas().style.cursor = '';
      popup.remove();
    }

    function handlePointerDown(event: PointerEvent) {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (isMapControlTarget(event.target)) return;

      const latest = latestRef.current;
      const field = latest.fields.find((item) => item.id === latest.selectedFieldId);
      if (!field || !latest.editable || latest.editMode !== 'draw') return;

      event.preventDefault();
      event.stopPropagation();

      map.dragPan.disable();
      container.setPointerCapture?.(event.pointerId);

      const tracePoint = getTracePoint(map, event);
      activeTraceRef.current = {
        fieldId: field.id,
        pointerId: event.pointerId,
        points: [tracePoint],
        moved: false,
      };
      setSelectedPoint(null);
      setIsTracing(true);
      updateTracePreview([tracePoint]);
    }

    function handlePointerMove(event: PointerEvent) {
      const trace = activeTraceRef.current;
      if (!trace || trace.pointerId !== event.pointerId) return;

      event.preventDefault();
      event.stopPropagation();

      const nextPoint = getTracePoint(map, event);
      const lastPoint = trace.points[trace.points.length - 1];
      const distanceFromLast = pixelDistance(nextPoint.pixel, lastPoint.pixel);
      const distanceFromStart = pixelDistance(nextPoint.pixel, trace.points[0].pixel);

      if (distanceFromStart > 8) {
        trace.moved = true;
      }

      if (distanceFromLast >= TRACE_SAMPLE_DISTANCE_PX) {
        trace.points.push(nextPoint);
        updateTracePreview(trace.points);
      }
    }

    function handlePointerUp(event: PointerEvent) {
      const trace = activeTraceRef.current;
      if (!trace || trace.pointerId !== event.pointerId) return;

      event.preventDefault();
      event.stopPropagation();

      try {
        const latest = latestRef.current;
        const field = latest.fields.find((item) => item.id === trace.fieldId);
        const finalPoint = getTracePoint(map, event);
        const lastPoint = trace.points[trace.points.length - 1];

        if (pixelDistance(finalPoint.pixel, lastPoint.pixel) > 4) {
          trace.points.push(finalPoint);
        }

        if (field) {
          if (!latest.editable) return;

          const generated = trace.moved
            ? simplifyTrace(trace.points).map((point) => point.latLng)
            : [trace.points[0].latLng];
          const holeCandidate = sanitizeRing(generated);

          if (holeCandidate && shouldCreateHole(field, trace.points, holeCandidate)) {
            const holes = sanitizeHoles([...getValidHoles(field), holeCandidate], field.boundary);
            latest.onBoundaryChange(field.id, field.boundary, holes);
            const createdHole = holes[holes.length - 1];
            setSelectedPoint(
              createdHole
                ? {
                    ring: 'hole',
                    holeIndex: holes.length - 1,
                    index: createdHole.length - 1,
                  }
                : null,
            );
          } else if (isInteriorTrace(field, generated)) {
            setSearchStatus('Close the loop to add an exclusion');
            setSelectedPoint(null);
          } else {
            const nextBoundary = mergeTraceIntoBoundary(field.boundary, generated);
            latest.onBoundaryChange(field.id, nextBoundary, getValidHoles(field));
            setSelectedPoint(
              nextBoundary.length ? { ring: 'outer', index: nextBoundary.length - 1 } : null,
            );
          }
        }
      } catch (error) {
        console.error('Could not finish drawing field shape', error);
        setSearchStatus('Could not finish drawing');
      } finally {
        finishTrace(container);
      }
    }

    function cancelTrace(event: PointerEvent) {
      const trace = activeTraceRef.current;
      if (!trace || trace.pointerId !== event.pointerId) return;

      event.preventDefault();
      event.stopPropagation();
      finishTrace(container);
    }

    function handleMapLoad() {
      if (disposed) return;
      try {
        ensureMapLayers(map);
        map.on('click', FIELD_FILL_LAYER_ID, handleLayerClick);
        map.on('click', HOLE_FILL_LAYER_ID, handleLayerClick);
        map.on('mousemove', FIELD_FILL_LAYER_ID, showFieldPopup);
        map.on('mouseleave', FIELD_FILL_LAYER_ID, hideFieldPopup);
        map.on('mousemove', HOLE_FILL_LAYER_ID, showFieldPopup);
        map.on('mouseleave', HOLE_FILL_LAYER_ID, hideFieldPopup);
        reportViewport();
        setMapReadyKey((key) => key + 1);
      } catch (error) {
        console.error('Could not prepare field map layers', error);
        setSearchStatus('Could not prepare the map');
      }
    }

    function reportViewport() {
      if (!onViewportChange) return;
      const mapCenter = map.getCenter();
      onViewportChange({
        center: { lat: mapCenter.lat, lng: mapCenter.lng },
        zoom: map.getZoom(),
        bearing: map.getBearing(),
        pitch: map.getPitch(),
      });
    }

    map.on('load', handleMapLoad);
    map.on('move', reportViewport);

    mapRef.current = map;

    return () => {
      disposed = true;
      map.off('load', handleMapLoad);
      map.off('move', reportViewport);
      container.removeEventListener('pointerdown', handlePointerDown);
      container.removeEventListener('pointermove', handlePointerMove);
      container.removeEventListener('pointerup', handlePointerUp);
      container.removeEventListener('pointercancel', cancelTrace);
      clearMarkers();
      popup.remove();
      map.remove();
      mapRef.current = null;
      popupRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReadyKey) return;
    const mapStructureReady = hasRequiredMapStructure(map);
    if (!mapStructureReady && !map.isStyleLoaded()) {
      const retryWhenStyleLoads = () => setMapReadyKey((key) => key + 1);
      map.once('style.load', retryWhenStyleLoads);
      return () => {
        map.off('style.load', retryWhenStyleLoads);
      };
    }

    try {
      map.stop();
      if (!mapStructureReady) ensureMapLayers(map);
      clearMarkers();
      const fieldFeatures: Feature[] = [];
      const incompleteFeatures: Feature[] = [];
      const holeFeatures: Feature[] = [];
      fields.forEach((field) => {
        const isSelected = field.id === selectedFieldId;

        const properties = {
          id: field.id,
          name: field.name,
          color: field.color,
          selected: isSelected,
          acres: getCalculatedFieldAcres(field),
        };

        if (field.boundary.length >= 3) {
          fieldFeatures.push({
            type: 'Feature',
            properties,
            geometry: {
              type: 'Polygon',
              coordinates: [
                ringToCoordinates(field.boundary),
                ...getValidHoles(field).map(ringToCoordinates),
              ],
            },
          });

          getValidHoles(field).forEach((hole) => {
            holeFeatures.push({
              type: 'Feature',
              properties,
              geometry: {
                type: 'Polygon',
                coordinates: [ringToCoordinates(hole)],
              },
            });
          });
        }

        if (field.boundary.length > 1 && field.boundary.length < 3) {
          incompleteFeatures.push({
            type: 'Feature',
            properties,
            geometry: {
              type: 'LineString',
              coordinates: field.boundary.map(toLngLat),
            },
          });
        }

        if (!editable && field.boundary.length < 3) {
          const point = getFieldWeatherPoint(field);
          if (point) {
            markersRef.current.push(
              addFieldLocationMarker(
                map,
                field,
                point,
                isSelected,
                (fieldId) => latestRef.current.onSelectField(fieldId),
              ),
            );
          }
        }

        if (editable && editMode === 'draw') {
          if (isSelected) {
            addEditableBoundaryHandles(map, field);
          } else {
            markersRef.current.push(
              ...addReadOnlyBoundaryDots(map, field, (fieldId) => latestRef.current.onSelectField(fieldId)),
            );
          }
        }
      });

      setGeoJsonSource(map, FIELD_SOURCE_ID, featureCollection(fieldFeatures));
      setGeoJsonSource(map, INCOMPLETE_SOURCE_ID, featureCollection(incompleteFeatures));
      setGeoJsonSource(map, HOLE_SOURCE_ID, featureCollection(holeFeatures));
    } catch (error) {
      console.error('Could not draw field map layers', error);
      setSearchStatus('Could not draw this boundary');
    }
  }, [
    editMode,
    editable,
    fields,
    mapReadyKey,
    selectedFieldId,
    selectedPoint,
  ]);

  function addEditableBoundaryHandles(map: mapboxgl.Map, field: Field) {
    addEditableRingHandles(map, field, field.boundary, 'outer');
    getValidHoles(field).forEach((hole, holeIndex) => {
      addEditableRingHandles(map, field, hole, 'hole', holeIndex);
    });
  }

  function addEditableRingHandles(
    map: mapboxgl.Map,
    field: Field,
    ring: LatLngPoint[],
    ringType: 'outer' | 'hole',
    holeIndex?: number,
  ) {
    ring.forEach((point, index) => {
      const isSelected =
        ringType === 'outer'
          ? selectedPoint?.ring === 'outer' && selectedPoint.index === index
          : selectedPoint?.ring === 'hole' &&
            selectedPoint.holeIndex === holeIndex &&
            selectedPoint.index === index;
      const element = createVertexElement(field.color, isSelected);
      element.title = `${ringType === 'hole' ? 'Exclusion' : 'Point'} ${index + 1}`;

      const vertex = new mapboxgl.Marker({
        element,
        anchor: 'center',
        draggable: true,
      })
        .setLngLat(toLngLat(point))
        .addTo(map);

      element.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (suppressVertexClickRef.current) {
          suppressVertexClickRef.current = false;
          return;
        }
        onSelectField(field.id);
        setSelectedPoint(
          ringType === 'outer'
            ? { ring: 'outer', index }
            : { ring: 'hole', holeIndex: holeIndex ?? 0, index },
        );
      });

      vertex.on('dragstart', () => {
        map.dragPan.disable();
        activeVertexDragRef.current = {
          fieldId: field.id,
          ring: ringType,
          holeIndex,
          index,
          marker: vertex,
          startPixel: projectPoint(map, point),
          moved: false,
        };
      });

      vertex.on('drag', () => {
        const drag = activeVertexDragRef.current;
        if (
          !drag ||
          drag.fieldId !== field.id ||
          drag.ring !== ringType ||
          drag.holeIndex !== holeIndex ||
          drag.index !== index
        ) {
          return;
        }

        const latLng = toPoint(vertex.getLngLat());
        const pixel = projectPoint(map, latLng);
        drag.moved = drag.moved || pixelDistance(pixel, drag.startPixel) > 3;
        panMapNearEdge(map, pixel);
      });

      vertex.on('dragend', () => {
        const drag = activeVertexDragRef.current;
        if (!latestRef.current.editable) {
          finishVertexDrag();
          return;
        }
        if (
          !drag ||
          drag.fieldId !== field.id ||
          drag.ring !== ringType ||
          drag.holeIndex !== holeIndex ||
          drag.index !== index
        ) {
          finishVertexDrag();
          return;
        }

        if (drag.moved) {
          const currentField = latestRef.current.fields.find((item) => item.id === field.id);
          if (currentField) {
            const latLng = toPoint(vertex.getLngLat());
            if (ringType === 'outer') {
              const next = currentField.boundary.map((existing, pointIndex) =>
                pointIndex === index ? latLng : existing,
              );
              latestRef.current.onBoundaryChange(field.id, next, currentField.holes ?? []);
            } else {
              const nextHoles = (currentField.holes ?? []).map((hole, currentHoleIndex) =>
                currentHoleIndex === holeIndex
                  ? hole.map((existing, pointIndex) => (pointIndex === index ? latLng : existing))
                  : hole,
              );
              latestRef.current.onBoundaryChange(field.id, currentField.boundary, nextHoles);
            }
          }
          suppressVertexClick();
        }

        setSelectedPoint(
          ringType === 'outer'
            ? { ring: 'outer', index }
            : { ring: 'hole', holeIndex: holeIndex ?? 0, index },
        );
        finishVertexDrag();
      });

      markersRef.current.push(vertex);
    });
  }

  function undoBoundaryPoint() {
    if (!editable || !selectedField) return;
    onBoundaryChange(selectedField.id, selectedField.boundary.slice(0, -1), selectedField.holes ?? []);
    setSelectedPoint(null);
  }

  function removeSelectedVertex() {
    if (!editable || !selectedField || selectedPoint === null) return;
    if (selectedPoint.ring === 'outer') {
      onBoundaryChange(
        selectedField.id,
        selectedField.boundary.filter((_, index) => index !== selectedPoint.index),
        selectedField.holes ?? [],
      );
    } else {
      const holes = [...(selectedField.holes ?? [])];
      const hole = holes[selectedPoint.holeIndex]?.filter((_, index) => index !== selectedPoint.index) ?? [];
      if (hole.length >= 3) {
        holes[selectedPoint.holeIndex] = hole;
      } else {
        holes.splice(selectedPoint.holeIndex, 1);
      }
      onBoundaryChange(selectedField.id, selectedField.boundary, holes);
    }
    setSelectedPoint(null);
  }

  function clearBoundary() {
    if (!editable || !selectedField) return;
    if (!window.confirm('Clear the entire field outline?')) return;
    onBoundaryChange(selectedField.id, [], []);
    setSelectedPoint(null);
  }

  function updateTracePreview(points: TracePoint[]) {
    const map = mapRef.current;
    if (!map || !map.getSource(TRACE_SOURCE_ID)) return;
    setGeoJsonSource(map, TRACE_SOURCE_ID, traceFeatureCollection(points));
  }

  function finishTrace(container: HTMLElement) {
    const pointerId = activeTraceRef.current?.pointerId;

    if (pointerId !== undefined && container.hasPointerCapture?.(pointerId)) {
      container.releasePointerCapture(pointerId);
    }

    activeTraceRef.current = null;
    const map = mapRef.current;
    if (map) {
      setGeoJsonSource(map, TRACE_SOURCE_ID, featureCollection([]));
      map.dragPan.enable();
    }
    setIsTracing(false);
  }

  function finishVertexDrag() {
    activeVertexDragRef.current = null;
    mapRef.current?.dragPan.enable();
  }

  function suppressVertexClick() {
    suppressVertexClickRef.current = true;
    window.setTimeout(() => {
      suppressVertexClickRef.current = false;
    }, 250);
  }

  function clearMarkers() {
    markersRef.current.forEach((marker) => marker.remove());
    markersRef.current = [];
  }

  function recenter() {
    const map = mapRef.current;
    if (!map) return;

    if (fitAll) {
      const bounds = getBoundsForFields(fields);
      if (bounds) {
        fitMapBounds(map, bounds, 15, 86);
        return;
      }
    }

    if (selectedField?.boundary.length) {
      const bounds = getBoundsForPoints(selectedField.boundary);
      if (bounds) {
        fitMapBounds(map, bounds, 17, 84);
        return;
      }
    }

    jumpToPoint(map, center, fields.length ? 13 : 4);
  }

  async function searchLocation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const map = mapRef.current;
    const query = searchQuery.trim();
    if (!map || !query) return;

    if (!MAPBOX_ACCESS_TOKEN) {
      setSearchStatus('Mapbox token missing');
      return;
    }

    const elapsed = Date.now() - lastGeocodeAtRef.current;
    if (elapsed < MIN_GEOCODE_INTERVAL_MS) {
      setSearchStatus('Give it a second');
      return;
    }

    lastGeocodeAtRef.current = Date.now();
    setSearchStatus('Searching');

    try {
      const url = new URL(
        `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(query)}.json`,
      );
      url.searchParams.set('access_token', MAPBOX_ACCESS_TOKEN);
      url.searchParams.set('limit', '1');
      url.searchParams.set('country', 'us');
      url.searchParams.set('types', 'address,place,postcode,locality,neighborhood,poi');

      const response = await fetch(url.toString(), {
        headers: {
          Accept: 'application/json',
        },
      });

      if (!response.ok) {
        throw new Error(`Search failed: ${response.status}`);
      }

      const results = (await response.json()) as MapboxGeocodeResponse;
      const result = results.features?.[0];
      const centerPoint = getFeatureCenter(result);
      if (!result || !centerPoint) {
        setSearchStatus('No results');
        return;
      }

      if (result.bbox) {
        const [west, south, east, north] = result.bbox;
        const bounds = new mapboxgl.LngLatBounds([west, south], [east, north]);
        fitMapBounds(map, bounds, 17, 84);
      } else {
        jumpToPoint(map, centerPoint, 16);
      }

      lastCenteredFieldIdRef.current = undefined;
      setEditMode('pan');
      setSearchStatus(shortPlaceName(result.place_name ?? result.text ?? 'Found'));
    } catch (error) {
      setSearchStatus(error instanceof Error ? error.message : 'Search failed');
    }
  }

  const selectedAcres = selectedField ? getCalculatedFieldAcres(selectedField) : 0;

  return (
    <div className={`field-map-shell ${activeEditMode === 'draw' ? 'draw-mode' : 'pan-mode'} ${isTracing ? 'tracing' : ''}`}>
      <div ref={containerRef} className="field-map" />
      <form className="map-search" role="search" aria-label="Search map location" onSubmit={searchLocation}>
        <Search size={17} aria-hidden="true" />
        <input
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          placeholder="Search address or place"
          aria-label="Search address or place"
        />
        <button type="submit" aria-label="Search map for this location">Go</button>
        {searchStatus && (
          <span role="status" aria-live="polite" aria-atomic="true">
            {searchStatus}
          </span>
        )}
      </form>
      <div className="map-toolbar" role="toolbar" aria-label="Map tools">
        <button
          className={activeEditMode === 'pan' ? 'icon-button active' : 'icon-button'}
          title="Pan map"
          aria-label="Pan map"
          aria-pressed={activeEditMode === 'pan'}
          type="button"
          onClick={() => setEditMode('pan')}
        >
          <Hand size={18} aria-hidden="true" />
        </button>
        {editable && (
          <>
            <button
              className={activeEditMode === 'draw' ? 'icon-button active' : 'icon-button'}
              title="Draw boundary"
              aria-label="Draw boundary"
              aria-pressed={activeEditMode === 'draw'}
              type="button"
              onClick={() => setEditMode('draw')}
            >
              <PencilLine size={18} aria-hidden="true" />
            </button>
            <button
              className="icon-button"
              title="Undo last point"
              aria-label="Undo last boundary point"
              type="button"
              onClick={undoBoundaryPoint}
              disabled={!selectedField?.boundary.length}
            >
              <Undo2 size={18} aria-hidden="true" />
            </button>
            <button
              className="icon-button"
              title="Delete selected point"
              aria-label="Delete selected boundary point"
              type="button"
              onClick={removeSelectedVertex}
              disabled={selectedPoint === null}
            >
              <Trash2 size={18} aria-hidden="true" />
            </button>
            <button
              className="icon-button"
              title="Clear boundary"
              aria-label="Clear field boundary"
              type="button"
              onClick={clearBoundary}
              disabled={!selectedField?.boundary.length}
            >
              <Trash2 size={18} aria-hidden="true" />
            </button>
          </>
        )}
        <button
          className="icon-button"
          title="Recenter map"
          aria-label="Recenter map"
          type="button"
          onClick={recenter}
        >
          <RotateCcw size={18} aria-hidden="true" />
        </button>
      </div>

      {selectedField && (
        <div className="map-readout">
          <strong>{selectedField.name}</strong>
          <span>{formatNumber(selectedAcres, 2)} ac</span>
          <small>
            {selectedField.boundary.length} points
            {selectedField.holes?.length ? `, ${selectedField.holes.length} exclusions` : ''}
          </small>
        </div>
      )}
    </div>
  );
}

function addReadOnlyBoundaryDots(
  map: mapboxgl.Map,
  field: Field,
  onSelectField: (fieldId: string) => void,
) {
  return field.boundary.map((point) => {
    const element = createReadOnlyVertexElement(field.color);
    element.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      onSelectField(field.id);
    });

    const marker = new mapboxgl.Marker({
      element,
      anchor: 'center',
    })
      .setLngLat(toLngLat(point))
      .addTo(map);
    return marker;
  });
}

function addFieldLocationMarker(
  map: mapboxgl.Map,
  field: Field,
  point: LatLngPoint,
  selected: boolean,
  onSelectField: (fieldId: string) => void,
) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = selected ? 'field-location-marker selected' : 'field-location-marker';
  element.style.setProperty('--field-color', field.color);
  element.setAttribute('aria-label', `Select ${field.name}`);

  const dot = document.createElement('span');
  dot.className = 'field-location-marker-dot';
  dot.setAttribute('aria-hidden', 'true');

  const label = document.createElement('span');
  label.textContent = field.name;
  element.append(dot, label);
  element.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onSelectField(field.id);
  });

  return new mapboxgl.Marker({ element, anchor: 'bottom' })
    .setLngLat(toLngLat(point))
    .addTo(map);
}

function getTracePoint(map: mapboxgl.Map, event: PointerEvent): TracePoint {
  const pixel = getEventPixel(map, event);
  const latLng = map.unproject([pixel.x, pixel.y]);
  return {
    latLng: toPoint(latLng),
    pixel,
  };
}

function simplifyTrace(points: TracePoint[]) {
  if (points.length <= 2) return points;

  const simplified = ramerDouglasPeucker(points, TRACE_SIMPLIFY_TOLERANCE_PX);
  const deduped = dedupeTracePoints(simplified);

  if (deduped.length <= TRACE_MAX_NODES) {
    return deduped;
  }

  const capped: TracePoint[] = [];
  for (let index = 0; index < TRACE_MAX_NODES; index += 1) {
    const sourceIndex = Math.round((index * (deduped.length - 1)) / (TRACE_MAX_NODES - 1));
    capped.push(deduped[sourceIndex]);
  }

  return dedupeTracePoints(capped);
}

function ramerDouglasPeucker(points: TracePoint[], tolerance: number): TracePoint[] {
  if (points.length <= 2) return points;

  let maxDistance = 0;
  let splitIndex = 0;
  const start = points[0];
  const end = points[points.length - 1];

  for (let index = 1; index < points.length - 1; index += 1) {
    const distance = perpendicularDistance(points[index].pixel, start.pixel, end.pixel);
    if (distance > maxDistance) {
      maxDistance = distance;
      splitIndex = index;
    }
  }

  if (maxDistance <= tolerance) {
    return [start, end];
  }

  const left = ramerDouglasPeucker(points.slice(0, splitIndex + 1), tolerance);
  const right = ramerDouglasPeucker(points.slice(splitIndex), tolerance);
  return [...left.slice(0, -1), ...right];
}

function perpendicularDistance(point: PixelPoint, start: PixelPoint, end: PixelPoint) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;

  if (dx === 0 && dy === 0) {
    return pixelDistance(point, start);
  }

  return Math.abs(dy * point.x - dx * point.y + end.x * start.y - end.y * start.x) /
    Math.sqrt(dx * dx + dy * dy);
}

function dedupeTracePoints(points: TracePoint[]) {
  return points.filter((point, index, all) => {
    if (index === 0) return true;
    return pixelDistance(point.pixel, all[index - 1].pixel) > 2;
  });
}

function mergeTraceIntoBoundary(boundary: LatLngPoint[], generated: LatLngPoint[]) {
  const cleaned = generated.filter((point, index, all) => {
    if (index === 0) return true;
    return distanceMeters(point, all[index - 1]) > 0.4;
  });

  if (cleaned.length > 3 && distanceMeters(cleaned[0], cleaned[cleaned.length - 1]) < 3) {
    cleaned.pop();
  }

  if (!boundary.length) return cleaned;
  if (!cleaned.length) return boundary;

  const line =
    distanceMeters(boundary[boundary.length - 1], cleaned[0]) < 3 ? cleaned.slice(1) : cleaned;
  return [...boundary, ...line];
}

function shouldCreateHole(field: Field, tracePoints: TracePoint[], generated: LatLngPoint[]) {
  if (field.boundary.length < 3 || generated.length < 3 || tracePoints.length < 4) {
    return false;
  }

  const start = tracePoints[0].pixel;
  const end = tracePoints[tracePoints.length - 1].pixel;
  if (pixelDistance(start, end) > TRACE_HOLE_CLOSE_DISTANCE_PX) {
    return false;
  }

  return isInteriorTrace(field, generated);
}

function isInteriorTrace(field: Field, generated: LatLngPoint[]) {
  if (field.boundary.length < 3 || generated.length < 2) {
    return false;
  }

  const center = averagePoints(generated);
  if (!center || !pointInPolygon(center, field.boundary)) {
    return false;
  }

  const insidePoints = generated.filter((point) => pointInPolygon(point, field.boundary)).length;
  return insidePoints / generated.length >= 0.8;
}

function sanitizeRing(points: unknown) {
  if (!Array.isArray(points)) return undefined;

  const cleaned = points
    .map(toFinitePoint)
    .filter((point): point is LatLngPoint => Boolean(point))
    .filter((point, index, all) => index === 0 || distanceMeters(point, all[index - 1]) > 0.4);

  if (cleaned.length > 3 && distanceMeters(cleaned[0], cleaned[cleaned.length - 1]) < 1) {
    cleaned.pop();
  }

  return isUsableRing(cleaned) ? cleaned : undefined;
}

function sanitizeHoles(holes: unknown, boundary: LatLngPoint[]) {
  if (!Array.isArray(holes)) return [];

  const outer = sanitizeRing(boundary);
  if (!outer) return [];

  return holes.flatMap((hole) => {
    const ring = sanitizeRing(hole);
    if (!ring) return [];
    const center = averagePoints(ring);
    return center && pointInPolygon(center, outer) ? [ring] : [];
  });
}

function getValidHoles(field: Field) {
  return sanitizeHoles(field.holes ?? [], field.boundary);
}

function isUsableRing(points: LatLngPoint[]) {
  return points.length >= 3 && points.every(isFinitePoint) && calculateRingSpreadMeters(points) > 2;
}

function isFinitePoint(point: LatLngPoint) {
  return Number.isFinite(point.lat) && Number.isFinite(point.lng);
}

function toFinitePoint(point: unknown): LatLngPoint | undefined {
  if (!point || typeof point !== 'object') return undefined;

  const candidate = point as Partial<Record<keyof LatLngPoint, unknown>>;
  const lat = Number(candidate.lat);
  const lng = Number(candidate.lng);

  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : undefined;
}

function calculateRingSpreadMeters(points: LatLngPoint[]) {
  const center = averagePoints(points);
  if (!center) return 0;
  return Math.max(...points.map((point) => distanceMeters(point, center)));
}

function averagePoints(points: LatLngPoint[]) {
  if (!points.length) return undefined;
  const total = points.reduce(
    (sum, point) => ({
      lat: sum.lat + point.lat,
      lng: sum.lng + point.lng,
    }),
    { lat: 0, lng: 0 },
  );
  return {
    lat: total.lat / points.length,
    lng: total.lng / points.length,
  };
}

function pointInPolygon(point: LatLngPoint, polygon: LatLngPoint[]) {
  let inside = false;

  for (
    let current = 0, previous = polygon.length - 1;
    current < polygon.length;
    previous = current, current += 1
  ) {
    const currentPoint = polygon[current];
    const previousPoint = polygon[previous];
    const intersects =
      (currentPoint.lat > point.lat) !== (previousPoint.lat > point.lat) &&
      point.lng <
        ((previousPoint.lng - currentPoint.lng) * (point.lat - currentPoint.lat)) /
          (previousPoint.lat - currentPoint.lat) +
          currentPoint.lng;

    if (intersects) {
      inside = !inside;
    }
  }

  return inside;
}

function distanceMeters(a: LatLngPoint, b: LatLngPoint) {
  const latMeters = (b.lat - a.lat) * 111_320;
  const lngMeters =
    (b.lng - a.lng) * 111_320 * Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  return Math.sqrt(latMeters * latMeters + lngMeters * lngMeters);
}

function ensureMapLayers(map: mapboxgl.Map) {
  if (!map.getSource(FIELD_SOURCE_ID)) {
    map.addSource(FIELD_SOURCE_ID, {
      type: 'geojson',
      data: featureCollection([]),
    });
  }

  if (!map.getSource(INCOMPLETE_SOURCE_ID)) {
    map.addSource(INCOMPLETE_SOURCE_ID, {
      type: 'geojson',
      data: featureCollection([]),
    });
  }

  if (!map.getSource(HOLE_SOURCE_ID)) {
    map.addSource(HOLE_SOURCE_ID, {
      type: 'geojson',
      data: featureCollection([]),
    });
  }

  if (!map.getSource(TRACE_SOURCE_ID)) {
    map.addSource(TRACE_SOURCE_ID, {
      type: 'geojson',
      data: featureCollection([]),
    });
  }

  if (!map.getLayer(FIELD_FILL_LAYER_ID)) {
    map.addLayer({
      id: FIELD_FILL_LAYER_ID,
      type: 'fill',
      source: FIELD_SOURCE_ID,
      paint: {
        'fill-color': ['get', 'color'],
        'fill-opacity': ['case', ['boolean', ['get', 'selected'], false], 0.28, 0.16],
      },
    });
  }

  if (!map.getLayer(FIELD_LINE_LAYER_ID)) {
    map.addLayer({
      id: FIELD_LINE_LAYER_ID,
      type: 'line',
      source: FIELD_SOURCE_ID,
      paint: {
        'line-color': ['case', ['boolean', ['get', 'selected'], false], '#1e1f1c', ['get', 'color']],
        'line-width': ['case', ['boolean', ['get', 'selected'], false], 4, 2],
      },
    });
  }

  if (!map.getLayer(INCOMPLETE_LAYER_ID)) {
    map.addLayer({
      id: INCOMPLETE_LAYER_ID,
      type: 'line',
      source: INCOMPLETE_SOURCE_ID,
      paint: {
        'line-color': ['get', 'color'],
        'line-width': 3,
        'line-dasharray': [2, 2],
      },
    });
  }

  if (!map.getLayer(HOLE_FILL_LAYER_ID)) {
    map.addLayer({
      id: HOLE_FILL_LAYER_ID,
      type: 'fill',
      source: HOLE_SOURCE_ID,
      paint: {
        'fill-color': '#f6f0e5',
        'fill-opacity': 0.82,
      },
    });
  }

  if (!map.getLayer(HOLE_LINE_LAYER_ID)) {
    map.addLayer({
      id: HOLE_LINE_LAYER_ID,
      type: 'line',
      source: HOLE_SOURCE_ID,
      paint: {
        'line-color': '#d9a441',
        'line-width': ['case', ['boolean', ['get', 'selected'], false], 3, 2],
      },
    });
  }

  if (!map.getLayer(TRACE_LAYER_ID)) {
    map.addLayer({
      id: TRACE_LAYER_ID,
      type: 'line',
      source: TRACE_SOURCE_ID,
      paint: {
        'line-color': '#d9a441',
        'line-width': 5,
        'line-opacity': 0.95,
      },
      layout: {
        'line-cap': 'round',
        'line-join': 'round',
      },
    });
  }
}

function hasRequiredMapStructure(map: mapboxgl.Map) {
  return Boolean(
    map.getSource(FIELD_SOURCE_ID) &&
    map.getSource(INCOMPLETE_SOURCE_ID) &&
    map.getSource(HOLE_SOURCE_ID) &&
    map.getSource(TRACE_SOURCE_ID) &&
    map.getLayer(FIELD_FILL_LAYER_ID) &&
    map.getLayer(FIELD_LINE_LAYER_ID) &&
    map.getLayer(INCOMPLETE_LAYER_ID) &&
    map.getLayer(HOLE_FILL_LAYER_ID) &&
    map.getLayer(HOLE_LINE_LAYER_ID) &&
    map.getLayer(TRACE_LAYER_ID)
  );
}

function setGeoJsonSource(map: mapboxgl.Map, sourceId: string, data: FeatureCollection) {
  const source = map.getSource(sourceId) as GeoJSONSource | undefined;
  source?.setData(data);
}

function featureCollection(features: Feature[]): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features,
  };
}

function traceFeatureCollection(points: TracePoint[]) {
  if (points.length < 2) return featureCollection([]);
  return featureCollection([
    {
      type: 'Feature',
      properties: {},
      geometry: {
        type: 'LineString',
        coordinates: points.map((point) => toLngLat(point.latLng)),
      },
    },
  ]);
}

function ringToCoordinates(points: LatLngPoint[]) {
  const coordinates = points.map(toLngLat);
  const first = coordinates[0];
  const last = coordinates[coordinates.length - 1];
  if (first && last && (first[0] !== last[0] || first[1] !== last[1])) {
    coordinates.push(first);
  }
  return coordinates;
}

function getBoundsForPoints(points: LatLngPoint[]) {
  if (!points.length) return undefined;
  const bounds = new mapboxgl.LngLatBounds();
  points.forEach((point) => bounds.extend(toLngLat(point)));
  return bounds.isEmpty() ? undefined : bounds;
}

function getBoundsForFields(fields: Field[]) {
  const points = fields.flatMap((field) => {
    if (field.boundary.length) return field.boundary;
    const point = getFieldWeatherPoint(field);
    return point ? [point] : [];
  });
  return getBoundsForPoints(points);
}

function getAllFieldsViewKey(fields: Field[]) {
  return `all:${fields.map((field) => {
    const points = field.boundary.length
      ? field.boundary
      : (() => {
          const point = getFieldWeatherPoint(field);
          return point ? [point] : [];
        })();
    return `${field.id}:${points.map((point) => `${point.lat.toFixed(6)},${point.lng.toFixed(6)}`).join(';')}`;
  }).join('|')}`;
}

function fitMapBounds(
  map: mapboxgl.Map,
  bounds: mapboxgl.LngLatBounds,
  maxZoom: number,
  padding: number,
) {
  map.fitBounds(bounds, {
    maxZoom,
    padding,
    duration: 0,
  });
}

function jumpToPoint(map: mapboxgl.Map, point: LatLngPoint, zoom: number) {
  map.jumpTo({
    center: toLngLat(point),
    zoom,
  });
}

function projectPoint(map: mapboxgl.Map, point: LatLngPoint): PixelPoint {
  const projected = map.project(toLngLat(point));
  return { x: projected.x, y: projected.y };
}

function getEventPixel(map: mapboxgl.Map, event: PointerEvent): PixelPoint {
  const rect = map.getCanvasContainer().getBoundingClientRect();
  return {
    x: event.clientX - rect.left,
    y: event.clientY - rect.top,
  };
}

function panMapNearEdge(map: mapboxgl.Map, point: PixelPoint) {
  const canvas = map.getCanvas();
  const edge = 54;
  let dx = 0;
  let dy = 0;

  if (point.x < edge) dx = -18;
  if (point.x > canvas.clientWidth - edge) dx = 18;
  if (point.y < edge) dy = -18;
  if (point.y > canvas.clientHeight - edge) dy = 18;

  if (dx || dy) {
    map.panBy([dx, dy], { duration: 0 });
  }
}

function pixelDistance(a: PixelPoint, b: PixelPoint) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return Math.sqrt(dx * dx + dy * dy);
}

function isMapControlTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    Boolean(target.closest('.mapboxgl-ctrl, .map-search, .map-toolbar, .boundary-node-hit, .boundary-node'))
  );
}

function getLayerFeatureProperties(event: mapboxgl.MapMouseEvent) {
  const layerEvent = event as mapboxgl.MapMouseEvent & {
    features?: Array<{
      properties?: Record<string, unknown> | null;
    }>;
  };
  return layerEvent.features?.[0]?.properties ?? undefined;
}

function shortPlaceName(displayName: string) {
  return displayName.split(',').slice(0, 2).join(',').trim() || 'Found';
}

function getFeatureCenter(feature: MapboxGeocodeFeature | undefined): LatLngPoint | undefined {
  const coordinates = feature?.center ?? feature?.geometry?.coordinates;
  if (!coordinates) return undefined;
  const [lng, lat] = coordinates;
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : undefined;
}

function toPoint(latLng: mapboxgl.LngLatLike | mapboxgl.LngLat): LatLngPoint {
  const normalized = mapboxgl.LngLat.convert(latLng);
  return {
    lat: Number(normalized.lat.toFixed(6)),
    lng: Number(normalized.lng.toFixed(6)),
  };
}

function toLngLat(point: LatLngPoint): [number, number] {
  return [point.lng, point.lat];
}

function createVertexElement(color: string, selected: boolean) {
  const hit = document.createElement('span');
  hit.className = 'boundary-node-hit';
  hit.style.setProperty('--node-color', color);

  const node = document.createElement('span');
  node.className = selected ? 'boundary-node selected' : 'boundary-node';
  hit.append(node);

  return hit;
}

function createReadOnlyVertexElement(color: string) {
  const hit = document.createElement('span');
  hit.className = 'boundary-node-hit read-only';
  hit.style.setProperty('--node-color', color);

  const node = document.createElement('span');
  node.className = 'boundary-node read-only';
  hit.append(node);

  return hit;
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
