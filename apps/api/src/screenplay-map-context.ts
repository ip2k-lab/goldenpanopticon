/** Public, typed subset of migration009. Unknown methods never become scene evidence. */
import {checkpointLabel} from './checkpoint-label.js';
export type MapContext = {
  method_revision: 'bsp-world-rays-v1';
  context_status: 'estimated';
  context_generation: string;
  gameplay_generation: string;
  bsp_sha256: string;
  map_hash_hex: string;
  map_hash_algorithm: 'source_lumps_1_63_md5_empirical';
  entity_lump_sha256: string;
  entity_lump_authenticated: false;
  bsp_version: 20;
  map_revision: number;
  environment_value: 'INT' | 'EXT';
  environment_basis: 'actor_bsp_geometry';
  environment_confidence: number;
  landmark_kind: 'control_point' | null;
  landmark_index: number | null;
  landmark_name?: string | null;
  landmark_basis: 'actor_bsp_landmark' | null;
  landmark_distance_units: number | null;
  landmark_confidence: number | null;
  landmark_line_of_sight: true | null;
  evidence_rule: 'direct_overhead_sky' | 'roof_and_eight_blocked_diagonals' | 'covered_open_sides' | 'roof_with_limited_sky_openings';
  sky_rays: number;
  blocked_rays: number;
  missing_rays: number;
  floor_distance_units: number;
  trace_scope: 'static_world_brushes';
};
const rules = new Set(['direct_overhead_sky', 'roof_and_eight_blocked_diagonals', 'covered_open_sides', 'roof_with_limited_sky_openings']);
const bounded = (value: unknown, max: number, integer = false): number | null => {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= max && (!integer || Number.isSafeInteger(n)) ? n : null;
};
const generation = (value: unknown) => {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  const s = String(value);
  return s.length <= 19 && /^[1-9][0-9]*$/.test(s) && BigInt(s) <= 9223372036854775807n ? s : null;
};
export function mapContext(row: Record<string, unknown>): MapContext | null {
  if (row.method_revision !== 'bsp-world-rays-v1' || row.context_status !== 'estimated' ||
      row.map_hash_algorithm !== 'source_lumps_1_63_md5_empirical' || row.entity_lump_authenticated !== false ||
      row.environment_basis !== 'actor_bsp_geometry' || !['INT', 'EXT'].includes(String(row.environment_value)) ||
      row.trace_scope !== 'static_world_brushes' || !rules.has(String(row.evidence_rule))) return null;
  for (const [key, length] of [['bsp_sha256', 64], ['map_hash_hex', 32], ['entity_lump_sha256', 64]] as const)
    if (typeof row[key] !== 'string' || !(new RegExp(`^[a-f0-9]{${length}}$`)).test(row[key])) return null;
  const contextGeneration = generation(row.context_generation), gameplayGeneration = generation(row.gameplay_generation),
    revision = bounded(row.map_revision, 2147483647, true), version = bounded(row.bsp_version, 20, true),
    confidence = bounded(row.environment_confidence, 1), sky = bounded(row.sky_rays, 9, true),
    blocked = bounded(row.blocked_rays, 9, true), missing = bounded(row.missing_rays, 9, true),
    floor = bounded(row.floor_distance_units, 304);
  if (!contextGeneration || !gameplayGeneration || revision === null || version !== 20 || confidence === null ||
      sky === null || blocked === null || missing === null || sky + blocked + missing !== 9 || floor === null) return null;
  const hasLandmark = row.landmark_kind != null || row.landmark_index != null || row.landmark_basis != null ||
    row.landmark_distance_units != null || row.landmark_confidence != null || row.landmark_line_of_sight != null;
  const index = bounded(row.landmark_index, 7, true), distance = bounded(row.landmark_distance_units, 384),
    landmarkConfidence = bounded(row.landmark_confidence, 0.55);
  if (hasLandmark && (row.landmark_kind !== 'control_point' || row.landmark_basis !== 'actor_bsp_landmark' ||
      row.landmark_line_of_sight !== true || index === null || distance === null || landmarkConfidence === null)) return null;
  // Build an allowlist, never spread arbitrary view/sidecar properties into the response.
  return {
    method_revision: 'bsp-world-rays-v1', context_status: 'estimated',
    context_generation: contextGeneration, gameplay_generation: gameplayGeneration,
    bsp_sha256: row.bsp_sha256 as string, map_hash_hex: row.map_hash_hex as string,
    map_hash_algorithm: 'source_lumps_1_63_md5_empirical', entity_lump_sha256: row.entity_lump_sha256 as string,
    entity_lump_authenticated: false, bsp_version: 20, map_revision: revision,
    environment_value: row.environment_value as 'INT' | 'EXT', environment_basis: 'actor_bsp_geometry',
    environment_confidence: confidence, landmark_kind: hasLandmark ? 'control_point' : null,
    landmark_name: hasLandmark ? checkpointLabel(row.landmark_name) : null,
    landmark_index: hasLandmark ? index : null, landmark_basis: hasLandmark ? 'actor_bsp_landmark' : null,
    landmark_distance_units: hasLandmark ? distance : null, landmark_confidence: hasLandmark ? landmarkConfidence : null,
    landmark_line_of_sight: hasLandmark ? true : null, evidence_rule: row.evidence_rule as MapContext['evidence_rule'],
    sky_rays: sky, blocked_rays: blocked, missing_rays: missing, floor_distance_units: floor,
    trace_scope: 'static_world_brushes',
  };
}
