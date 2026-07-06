import { type FormEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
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
  onSelectField: (fieldId: string) => void;
  onBoundaryChange: (fieldId: string, boundary: LatLngPoint[], holes?: LatLngPoint[][]) => void;
};

type EditMode = 'pan' | 'draw';

const DEFAULT_CENTER: [number, number] = [39.8283, -98.5795];
const TRACE_SAMPLE_DISTANCE_PX = 18;
const TRACE_SIMPLIFY_TOLERANCE_PX = 9;
const TRACE_MAX_NODES = 34;
const TRACE_HOLE_CLOSE_DISTANCE_PX = 72;
const MIN_GEOCODE_INTERVAL_MS = 1100;

type TracePoint = {
  latLng: LatLngPoint;
  pixel: L.Point;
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
  pointerId: number;
  marker: L.Marker;
  startPixel: L.Point;
  moved: boolean;
};

type GeocodeResult = {
  display_name: string;
  lat: string;
  lon: string;
  boundingbox?: [string, string, string, string];
};

type SelectedPoint =
  | { ring: 'outer'; index: number }
  | { ring: 'hole'; holeIndex: number; index: number };

export function FieldMap({
  fields,
  selectedFieldId,
  onSelectField,
  onBoundaryChange,
}: FieldMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layerRef = useRef<L.LayerGroup | null>(null);
  const traceLayerRef = useRef<L.Polyline | null>(null);
  const activeTraceRef = useRef<ActiveTrace | null>(null);
  const activeVertexDragRef = useRef<ActiveVertexDrag | null>(null);
  const suppressVertexClickRef = useRef(false);
  const hasFitRef = useRef(false);
  const lastCenteredFieldIdRef = useRef<string | undefined>();
  const lastGeocodeAtRef = useRef(0);
  const [editMode, setEditMode] = useState<EditMode>('pan');
  const [isTracing, setIsTracing] = useState(false);
  const [selectedPoint, setSelectedPoint] = useState<SelectedPoint | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchStatus, setSearchStatus] = useState('');
  const [hiddenSelectedFieldId, setHiddenSelectedFieldId] = useState<string | undefined>();
  const selectedField = fields.find((field) => field.id === selectedFieldId);
  const latestRef = useRef({
    fields,
    selectedFieldId,
    editMode,
    onBoundaryChange,
  });

  latestRef.current = {
    fields,
    selectedFieldId,
    editMode,
    onBoundaryChange,
  };

  const center = useMemo<[number, number]>(() => {
    const centered = fields.map(getFieldWeatherPoint).find(Boolean);
    if (centered) return [centered.lat, centered.lng];
    return DEFAULT_CENTER;
  }, [fields]);

  useEffect(() => {
    setSelectedPoint(null);
  }, [selectedFieldId]);

  useEffect(() => {
    if (editMode === 'pan') {
      setSelectedPoint(null);
    }
  }, [editMode]);

  useLayoutEffect(() => {
    const map = mapRef.current;
    if (!map || !selectedField || lastCenteredFieldIdRef.current === selectedField.id) return;
    if (activeTraceRef.current || activeVertexDragRef.current) return;

    const weatherPoint = getFieldWeatherPoint(selectedField);
    if (!weatherPoint) return;

    setHiddenSelectedFieldId(selectedField.id);
    lastCenteredFieldIdRef.current = selectedField.id;

    if (selectedField.boundary.length >= 3) {
      const bounds = L.latLngBounds(selectedField.boundary.map((point) => [point.lat, point.lng]));
      if (bounds.isValid()) {
        const revealSelectedField = () => setHiddenSelectedFieldId(undefined);
        map.once('moveend zoomend', revealSelectedField);
        window.setTimeout(revealSelectedField, 80);
        map.fitBounds(bounds.pad(0.22), { maxZoom: 17, animate: false });
        return;
      }
    }

    map.setView([weatherPoint.lat, weatherPoint.lng], Math.max(map.getZoom(), 15), {
      animate: false,
    });
    setHiddenSelectedFieldId(undefined);
  }, [selectedField]);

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

    const initialCenter = center;
    const initialZoom = fields.length ? 13 : 4;

    const map = L.map(containerRef.current, {
      center: initialCenter,
      zoom: initialZoom,
      zoomControl: false,
      attributionControl: true,
      doubleClickZoom: false,
      fadeAnimation: false,
      markerZoomAnimation: false,
      zoomAnimation: false,
    });

    L.control.zoom({ position: 'topright' }).addTo(map);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);

    layerRef.current = L.layerGroup().addTo(map);
    traceLayerRef.current = L.polyline([], {
      color: '#d9a441',
      weight: 5,
      opacity: 0.95,
      lineCap: 'round',
      lineJoin: 'round',
    }).addTo(map);

    const container = map.getContainer();
    container.addEventListener('pointerdown', handlePointerDown);
    container.addEventListener('pointermove', handlePointerMove);
    container.addEventListener('pointerup', handlePointerUp);
    container.addEventListener('pointercancel', cancelTrace);

    function handlePointerDown(event: PointerEvent) {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (isMapControlTarget(event.target)) return;

      const latest = latestRef.current;
      const field = latest.fields.find((item) => item.id === latest.selectedFieldId);
      if (!field || latest.editMode !== 'draw') return;

      event.preventDefault();
      event.stopPropagation();

      map.dragging.disable();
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
      const distanceFromLast = nextPoint.pixel.distanceTo(lastPoint.pixel);
      const distanceFromStart = nextPoint.pixel.distanceTo(trace.points[0].pixel);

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

        if (finalPoint.pixel.distanceTo(lastPoint.pixel) > 4) {
          trace.points.push(finalPoint);
        }

        if (field) {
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

    mapRef.current = map;

    return () => {
      container.removeEventListener('pointerdown', handlePointerDown);
      container.removeEventListener('pointermove', handlePointerMove);
      container.removeEventListener('pointerup', handlePointerUp);
      container.removeEventListener('pointercancel', cancelTrace);
      map.remove();
      mapRef.current = null;
      traceLayerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const layers = layerRef.current;
    if (!map || !layers) return;

    map.stop();
    layers.clearLayers();
    const bounds = L.latLngBounds([]);

    try {
      fields.forEach((field) => {
        const isSelected = field.id === selectedFieldId;
        if (isSelected && hiddenSelectedFieldId === field.id) {
          return;
        }

        const stroke = isSelected ? '#1e1f1c' : field.color;
        const fillOpacity = isSelected ? 0.28 : 0.16;

        if (field.boundary.length >= 3) {
          const polygon = L.polygon(
            field.boundary.map((point) => [point.lat, point.lng] as L.LatLngExpression),
            {
              color: stroke,
              fillColor: field.color,
              fillOpacity,
              weight: isSelected ? 4 : 2,
            },
          );
          polygon.on('click', (event) => {
            L.DomEvent.stop(event);
            onSelectField(field.id);
          });
          polygon.bindTooltip(`${field.name} - ${formatNumber(getCalculatedFieldAcres(field), 2)} ac`);
          polygon.addTo(layers);
          polygon.getBounds().isValid() && bounds.extend(polygon.getBounds());

          getValidHoles(field).forEach((hole) => {
            const exclusion = L.polygon(
              hole.map((point) => [point.lat, point.lng] as L.LatLngExpression),
              {
                color: '#d9a441',
                fillColor: '#f6f0e5',
                fillOpacity: 0.82,
                lineCap: 'round',
                lineJoin: 'round',
                weight: isSelected ? 3 : 2,
              },
            );
            exclusion.on('click', (event) => {
              L.DomEvent.stop(event);
              onSelectField(field.id);
            });
            exclusion.addTo(layers);
          });
        }

        if (field.boundary.length > 0 && field.boundary.length < 3) {
          const polyline = L.polyline(
            field.boundary.map((point) => [point.lat, point.lng]),
            {
              color: field.color,
              weight: 3,
              dashArray: '6 6',
            },
          );
          polyline.addTo(layers);
        }

        field.boundary.forEach((point) => bounds.extend([point.lat, point.lng]));

        if (editMode === 'draw') {
          if (isSelected) {
            addEditableBoundaryHandles(layers, field);
          } else {
            addReadOnlyBoundaryDots(layers, field, onSelectField);
          }
        }
      });

      if (!hasFitRef.current) {
        if (bounds.isValid()) {
          map.fitBounds(bounds.pad(0.25), { maxZoom: 15, animate: false });
        }
        hasFitRef.current = true;
      }
    } catch (error) {
      console.error('Could not draw field map layers', error);
      setSearchStatus('Could not draw this boundary');
    }
  }, [editMode, fields, hiddenSelectedFieldId, onSelectField, selectedFieldId, selectedPoint]);

  function addEditableBoundaryHandles(layers: L.LayerGroup, field: Field) {
    addEditableRingHandles(layers, field, field.boundary, 'outer');
    getValidHoles(field).forEach((hole, holeIndex) => {
      addEditableRingHandles(layers, field, hole, 'hole', holeIndex);
    });
  }

  function addEditableRingHandles(
    layers: L.LayerGroup,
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
      const vertex = L.marker([point.lat, point.lng], {
        icon: vertexIcon(field.color, isSelected),
        keyboard: false,
        zIndexOffset: isSelected ? 1000 : 700,
      });

      vertex.on('click', (event) => {
        L.DomEvent.stop(event);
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

      vertex.bindTooltip(`${ringType === 'hole' ? 'Exclusion' : 'Point'} ${index + 1}`);
      vertex.addTo(layers);
      wireVertexDrag(vertex, field.id, ringType, index, holeIndex);
    });
  }

  function wireVertexDrag(
    vertex: L.Marker,
    fieldId: string,
    ring: 'outer' | 'hole',
    index: number,
    holeIndex?: number,
  ) {
    const element = vertex.getElement();
    const map = mapRef.current;
    if (!element || !map) return;

    element.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (latestRef.current.editMode !== 'draw') return;

      event.preventDefault();
      event.stopPropagation();

      map.dragging.disable();
      element.setPointerCapture?.(event.pointerId);
      activeVertexDragRef.current = {
        fieldId,
        ring,
        holeIndex,
        index,
        pointerId: event.pointerId,
        marker: vertex,
        startPixel: map.mouseEventToContainerPoint(event),
        moved: false,
      };
    });

    element.addEventListener('pointermove', (event) => {
      const drag = activeVertexDragRef.current;
      if (
        !drag ||
        drag.pointerId !== event.pointerId ||
        drag.fieldId !== fieldId ||
        drag.ring !== ring ||
        drag.holeIndex !== holeIndex ||
        drag.index !== index
      ) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      const latLng = map.mouseEventToLatLng(event);
      const pixel = map.mouseEventToContainerPoint(event);
      drag.marker.setLatLng(latLng);
      drag.moved = drag.moved || pixel.distanceTo(drag.startPixel) > 3;
      map.panInside(latLng, {
        paddingTopLeft: L.point(80, 130),
        paddingBottomRight: L.point(80, 80),
      });
    });

    element.addEventListener('pointerup', (event) => {
      const drag = activeVertexDragRef.current;
      if (
        !drag ||
        drag.pointerId !== event.pointerId ||
        drag.fieldId !== fieldId ||
        drag.ring !== ring ||
        drag.holeIndex !== holeIndex ||
        drag.index !== index
      ) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      if (drag.moved) {
        const currentField = latestRef.current.fields.find((item) => item.id === fieldId);
        if (currentField) {
          const latLng = drag.marker.getLatLng();
          if (ring === 'outer') {
            const next = currentField.boundary.map((existing, pointIndex) =>
              pointIndex === index ? toPoint(latLng) : existing,
            );
            latestRef.current.onBoundaryChange(fieldId, next, currentField.holes ?? []);
          } else {
            const nextHoles = (currentField.holes ?? []).map((hole, currentHoleIndex) =>
              currentHoleIndex === holeIndex
                ? hole.map((existing, pointIndex) =>
                    pointIndex === index ? toPoint(latLng) : existing,
                  )
                : hole,
            );
            latestRef.current.onBoundaryChange(fieldId, currentField.boundary, nextHoles);
          }
        }
        suppressVertexClick();
      }

      setSelectedPoint(
        ring === 'outer'
          ? { ring: 'outer', index }
          : { ring: 'hole', holeIndex: holeIndex ?? 0, index },
      );
      finishVertexDrag(element, event.pointerId);
    });

    element.addEventListener('pointercancel', (event) => {
      const drag = activeVertexDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      finishVertexDrag(element, event.pointerId);
    });
  }

  function undoBoundaryPoint() {
    if (!selectedField) return;
    onBoundaryChange(selectedField.id, selectedField.boundary.slice(0, -1), selectedField.holes ?? []);
    setSelectedPoint(null);
  }

  function removeSelectedVertex() {
    if (!selectedField || selectedPoint === null) return;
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
    if (!selectedField) return;
    onBoundaryChange(selectedField.id, [], []);
    setSelectedPoint(null);
  }

  function updateTracePreview(points: TracePoint[]) {
    traceLayerRef.current?.setLatLngs(points.map((point) => [point.latLng.lat, point.latLng.lng]));
  }

  function finishTrace(container: HTMLElement) {
    const pointerId = activeTraceRef.current?.pointerId;

    if (pointerId !== undefined && container.hasPointerCapture?.(pointerId)) {
      container.releasePointerCapture(pointerId);
    }

    activeTraceRef.current = null;
    traceLayerRef.current?.setLatLngs([]);
    mapRef.current?.dragging.enable();
    setIsTracing(false);
  }

  function finishVertexDrag(element: HTMLElement, pointerId: number) {
    if (element.hasPointerCapture?.(pointerId)) {
      element.releasePointerCapture(pointerId);
    }
    activeVertexDragRef.current = null;
    mapRef.current?.dragging.enable();
  }

  function suppressVertexClick() {
    suppressVertexClickRef.current = true;
    window.setTimeout(() => {
      suppressVertexClickRef.current = false;
    }, 250);
  }

  function recenter() {
    const map = mapRef.current;
    if (!map) return;

    if (selectedField?.boundary.length) {
      const bounds = L.latLngBounds(selectedField.boundary.map((point) => [point.lat, point.lng]));
      if (bounds.isValid()) {
        map.fitBounds(bounds.pad(0.24), { maxZoom: 17, animate: false });
        return;
      }
    }

    map.setView(center, fields.length ? 13 : 4, { animate: false });
  }

  async function searchLocation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const map = mapRef.current;
    const query = searchQuery.trim();
    if (!map || !query) return;

    const elapsed = Date.now() - lastGeocodeAtRef.current;
    if (elapsed < MIN_GEOCODE_INTERVAL_MS) {
      setSearchStatus('Give it a second');
      return;
    }

    lastGeocodeAtRef.current = Date.now();
    setSearchStatus('Searching');

    try {
      const url = new URL('https://nominatim.openstreetmap.org/search');
      url.searchParams.set('format', 'jsonv2');
      url.searchParams.set('q', query);
      url.searchParams.set('limit', '1');
      url.searchParams.set('addressdetails', '1');

      const response = await fetch(url.toString(), {
        headers: {
          Accept: 'application/json',
        },
      });

      if (!response.ok) {
        throw new Error(`Search failed: ${response.status}`);
      }

      const results = (await response.json()) as GeocodeResult[];
      const result = results[0];
      if (!result) {
        setSearchStatus('No results');
        return;
      }

      if (result.boundingbox) {
        const [south, north, west, east] = result.boundingbox.map(Number);
        const bounds = L.latLngBounds([south, west], [north, east]);
        if (bounds.isValid()) {
          map.fitBounds(bounds.pad(0.25), { maxZoom: 17, animate: false });
        } else {
          map.setView([Number(result.lat), Number(result.lon)], 16, { animate: false });
        }
      } else {
        map.setView([Number(result.lat), Number(result.lon)], 16, { animate: false });
      }

      lastCenteredFieldIdRef.current = undefined;
      setEditMode('pan');
      setSearchStatus(shortPlaceName(result.display_name));
    } catch (error) {
      setSearchStatus(error instanceof Error ? error.message : 'Search failed');
    }
  }

  const selectedAcres = selectedField ? getCalculatedFieldAcres(selectedField) : 0;

  return (
    <div className={`field-map-shell ${editMode === 'draw' ? 'draw-mode' : 'pan-mode'} ${isTracing ? 'tracing' : ''}`}>
      <div ref={containerRef} className="field-map" />
      <form className="map-search" onSubmit={searchLocation}>
        <Search size={17} />
        <input
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          placeholder="Search address or place"
          aria-label="Search address or place"
        />
        <button type="submit">Go</button>
        {searchStatus && <span>{searchStatus}</span>}
      </form>
      <div className="map-toolbar" aria-label="Map tools">
        <button
          className={editMode === 'pan' ? 'icon-button active' : 'icon-button'}
          title="Pan map"
          type="button"
          onClick={() => setEditMode('pan')}
        >
          <Hand size={18} />
        </button>
        <button
          className={editMode === 'draw' ? 'icon-button active' : 'icon-button'}
          title="Draw boundary"
          type="button"
          onClick={() => setEditMode('draw')}
        >
          <PencilLine size={18} />
        </button>
        <button
          className="icon-button"
          title="Undo last point"
          type="button"
          onClick={undoBoundaryPoint}
          disabled={!selectedField?.boundary.length}
        >
          <Undo2 size={18} />
        </button>
        <button
          className="icon-button"
          title="Delete selected point"
          type="button"
          onClick={removeSelectedVertex}
          disabled={selectedPoint === null}
        >
          <Trash2 size={18} />
        </button>
        <button
          className="icon-button"
          title="Clear boundary"
          type="button"
          onClick={clearBoundary}
          disabled={!selectedField?.boundary.length}
        >
          <Trash2 size={18} />
        </button>
        <button className="icon-button" title="Recenter map" type="button" onClick={recenter}>
          <RotateCcw size={18} />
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
  layers: L.LayerGroup,
  field: Field,
  onSelectField: (fieldId: string) => void,
) {
  field.boundary.forEach((point) => {
    const vertex = L.circleMarker([point.lat, point.lng], {
      radius: 4,
      color: '#ffffff',
      fillColor: field.color,
      fillOpacity: 1,
      weight: 2,
    });
    vertex.on('click', (event) => {
      L.DomEvent.stop(event);
      onSelectField(field.id);
    });
    vertex.addTo(layers);
  });
}

function getTracePoint(map: L.Map, event: PointerEvent): TracePoint {
  const latLng = map.mouseEventToLatLng(event);
  return {
    latLng: toPoint(latLng),
    pixel: map.mouseEventToContainerPoint(event),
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

function perpendicularDistance(point: L.Point, start: L.Point, end: L.Point) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;

  if (dx === 0 && dy === 0) {
    return point.distanceTo(start);
  }

  return Math.abs(dy * point.x - dx * point.y + end.x * start.y - end.y * start.x) /
    Math.sqrt(dx * dx + dy * dy);
}

function dedupeTracePoints(points: TracePoint[]) {
  return points.filter((point, index, all) => {
    if (index === 0) return true;
    return point.pixel.distanceTo(all[index - 1].pixel) > 2;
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
  if (start.distanceTo(end) > TRACE_HOLE_CLOSE_DISTANCE_PX) {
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

function isMapControlTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    Boolean(target.closest('.leaflet-control, .boundary-node-hit, .boundary-node'))
  );
}

function shortPlaceName(displayName: string) {
  return displayName.split(',').slice(0, 2).join(',').trim() || 'Found';
}

function toPoint(latLng: L.LatLng): LatLngPoint {
  return {
    lat: Number(latLng.lat.toFixed(6)),
    lng: Number(latLng.lng.toFixed(6)),
  };
}

function vertexIcon(color: string, selected: boolean) {
  return L.divIcon({
    className: '',
    html: `<span class="boundary-node-hit" style="--node-color:${color}"><span class="boundary-node ${selected ? 'selected' : ''}"></span></span>`,
    iconSize: [44, 44],
    iconAnchor: [22, 22],
  });
}
