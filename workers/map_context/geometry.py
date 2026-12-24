"""Read-only Source world-brush queries; estimates exclude props/moving geometry."""
from dataclasses import dataclass
import math
import re
import struct

from srctools import Vec
from srctools.bsp import BSP, BSP_LUMPS, VisTree
from srctools.tokenizer import Token, Tokenizer

SOLID_MASK = 1 | 2 | 8  # Valve CONTENTS_SOLID | WINDOW | GRATE.
SKY_MASK = 2 | 4  # Valve SURF_SKY2D | SURF_SKY.
EPS = 1e-7
CHECKPOINT_NAME = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9'().-]| (?! )){0,94}[A-Za-z0-9)]\Z|[A-Za-z0-9]\Z", re.ASCII)


def checkpoint_name(value):
    if not CHECKPOINT_NAME.fullmatch(value) or len(value) == 1 or value.casefold() in ('point', 'checkpoint', 'control point'):
        return None
    return value


def entity_origin(value):
    parts = value.split()
    if len(parts) != 3:
        raise ValueError('invalid entity origin')
    point = Vec(*(float(part) for part in parts))
    if not all(math.isfinite(component) for component in point):
        raise ValueError('nonfinite entity origin')
    return point


def point_metadata(data):
    """Read only point metadata; do not interpret unrelated entity I/O outputs.

    Some real BSPs have mixed output separators which the VMF output converter
    rejects. Geometry needs no outputs, connections or VMF entities.
    The maintained tokenizer still validates braces, quoted strings and escapes.
    """
    tokenizer = Tokenizer(data.decode('ascii', 'surrogateescape'), allow_escapes=True)
    current, first, count = None, True, 0
    result = {'team_control_point': [], 'sky_camera': []}
    for kind, value in tokenizer:
        if kind is Token.NEWLINE:
            continue
        if kind is Token.BRACE_OPEN:
            if current is not None:
                raise ValueError('nested BSP entity')
            current = {}
        elif kind is Token.BRACE_CLOSE:
            if current is None:
                raise ValueError('unbalanced BSP entity')
            if first and current.get('classname') != 'worldspawn':
                raise ValueError('missing worldspawn metadata')
            first = False; count += 1
            if count > 65536:
                raise ValueError('BSP entity metadata cap exceeded')
            if current.get('classname') in result:
                result[current['classname']].append(current)
            current = None
        elif kind is Token.EOF or (kind is Token.STRING and value == '\0'):
            if value == '\0':
                tokenizer.expect(Token.EOF)
            break
        elif kind is Token.STRING:
            if current is None:
                raise ValueError('BSP key outside entity')
            key, value = value.casefold(), tokenizer.expect(Token.STRING)
            if key in ('classname', 'origin', 'point_index', 'point_printname'):
                if key in current and current[key] != value:
                    raise ValueError('ambiguous BSP point metadata')
                current[key] = value
        else:
            raise ValueError('unexpected BSP entity token')
    if current is not None or first:
        raise ValueError('incomplete BSP entity metadata')
    return result


@dataclass(frozen=True)
class Hit:
    distance: float
    sky: bool


def clip_brush(brush, origin, direction, limit):
    """Intersect a ray with an outward-plane convex brush (distance in units)."""
    if not brush.contents.value & SOLID_MASK:
        return None
    enter, leave, entering = -math.inf, limit, None
    for side in brush.sides:
        offset = side.plane.normal.dot(origin) - side.plane.dist
        slope = side.plane.normal.dot(direction)
        if abs(slope) < EPS:
            if offset > EPS:
                return None
            continue
        t = -offset / slope
        if slope < 0 and t > enter:
            enter, entering = t, side
        elif slope > 0:
            leave = min(leave, t)
        if enter > leave + EPS:
            return None
    # A ray starting inside solid is invalid, not an immediate sky hit.
    if entering is None or enter < -EPS or enter > limit or leave < 0:
        return None
    flags = entering.texinfo.flags.value if entering.texinfo is not None else 0
    return Hit(max(0.0, enter), bool(flags & SKY_MASK))


class World:
    def __init__(self, path):
        self.bsp = BSP(path)
        if self.bsp.version.value != 20:
            raise ValueError("Only verified TF2 BSP version 20 is supported")
        # Use only world model 0; no physics models or moving brush entities.
        leaf_data = self.bsp.lumps[BSP_LUMPS.LEAFS].data
        root = struct.unpack_from('<i', self.bsp.lumps[BSP_LUMPS.MODELS].data, 36)[0]
        self.root = self.bsp.nodes[root]
        metadata = point_metadata(self.bsp.lumps[BSP_LUMPS.ENTITIES].data)
        # Valve dleaf_t stores area in the LOW nine bits, then seven flags.
        # srctools 2.7.0 shifts by seven instead; restore the on-disk area.
        for leaf, record in zip(self.bsp.visleafs, struct.iter_unpack('<ihh6h4Hh2x', leaf_data), strict=True):
            leaf.area = record[2] & 0x1ff
        self.landmarks = []
        candidates = {}
        for entity in metadata['team_control_point']:
            try:
                index = int(entity["point_index"])
                origin = entity_origin(entity["origin"])
                if not 0 <= index <= 7 or not all(math.isfinite(x) for x in origin):
                    continue
            except (ValueError, TypeError, KeyError):
                continue
            # Authored localization keys need a separate trusted localization source.
            name = checkpoint_name(entity.get('point_printname', ''))
            candidates.setdefault(index, []).append((origin, name))
        self.landmarks = [(index, *points[0]) for index, points in candidates.items() if len(points) == 1]
        self.skybox_areas = set()
        for camera in metadata['sky_camera']:
            # Invalid authored skybox metadata cannot silently become (0,0,0).
            origin = entity_origin(camera['origin'])
            leaf = self.leaf(origin)
            if leaf is not None:
                self.skybox_areas.add(leaf.area)

    def leaf(self, point):
        node = self.root
        if not point.in_bbox(node.mins, node.maxes):
            return None
        while isinstance(node, VisTree):
            # srctools 2.7 calls raw dnode.children[0] child_neg. Valve defines
            # children[0] as the front (positive-dot) side. Do not use the name
            # as a geometric sign; preserve the actual on-disk ordering.
            node = node.child_neg if point.dot(node.plane.normal) >= node.plane.dist else node.child_pos
        return node

    def trace(self, origin, direction, limit=65536.0):
        direction = direction.norm()
        stack = [(self.root, 0.0, limit)]
        tested = set()
        best = None
        while stack:
            node, low, high = stack.pop()
            if best is not None and low > best.distance:
                continue
            if not isinstance(node, VisTree):
                for brush in node.brushes:
                    if id(brush) in tested:
                        continue
                    tested.add(id(brush))
                    hit = clip_brush(brush, origin, direction, best.distance if best else limit)
                    if hit is not None and (best is None or hit.distance < best.distance):
                        best = hit
                continue
            normal = node.plane.normal
            base = origin.dot(normal) - node.plane.dist
            slope = direction.dot(normal)
            a, b = base + slope * low, base + slope * high
            if a >= EPS and b >= EPS:
                stack.append((node.child_neg, low, high))
            elif a <= -EPS and b <= -EPS:
                stack.append((node.child_pos, low, high))
            elif abs(slope) < EPS:
                stack.extend(((node.child_neg, low, high), (node.child_pos, low, high)))
            else:
                split = min(high, max(low, -base / slope))
                first, second = (node.child_neg, node.child_pos) if slope < 0 else (node.child_pos, node.child_neg)
                stack.extend(((second, split, high), (first, low, split)))
        return best

    def estimate(self, feet):
        eye = feet + Vec(0, 0, 48)
        leaf = self.leaf(eye)
        if leaf is None or leaf.contents.value & 1:
            return None, None, {"status": "outside_or_solid"}
        if leaf.area in self.skybox_areas:
            return None, None, {"status": "skybox_area"}
        if any(brush.contents.value & SOLID_MASK and all(
                side.plane.normal.dot(eye) < side.plane.dist - EPS for side in brush.sides
        ) for brush in leaf.brushes):
            return None, None, {"status": "outside_or_solid"}
        floor = self.trace(eye, Vec(0, 0, -1), 304)
        if floor is None or floor.sky:
            return None, None, {"status": "no_nearby_world_floor"}
        directions = [Vec(0, 0, 1)] + [Vec(math.cos(i * math.pi / 4), math.sin(i * math.pi / 4), 1) for i in range(8)]
        hits = [self.trace(eye, direction) for direction in directions]
        sky = sum(hit is not None and hit.sky for hit in hits)
        blocked = sum(hit is not None and not hit.sky for hit in hits)
        evidence = {"status": "estimated", "sky_rays": sky, "blocked_rays": blocked,
                    "missing_rays": 9 - sky - blocked, "floor_distance_units": round(floor.distance, 3),
                    "eye_height_units": 48, "trace_scope": "static_world_brushes"}
        environment = None
        if hits[0] is not None and hits[0].sky:
            environment = {"value": "EXT", "basis": "actor_bsp_geometry", "confidence": 0.85}
            evidence["rule"] = "direct_overhead_sky"
        elif blocked == 9:
            environment = {"value": "INT", "basis": "actor_bsp_geometry", "confidence": 0.75}
            evidence["rule"] = "roof_and_eight_blocked_diagonals"
        elif hits[0] is not None and not hits[0].sky and sky >= 4:
            environment = {"value": "EXT", "basis": "actor_bsp_geometry", "confidence": 0.60}
            evidence["rule"] = "covered_open_sides"
        elif hits[0] is not None and not hits[0].sky and sky <= 2 and blocked + sky == 9:
            environment = {"value": "INT", "basis": "actor_bsp_geometry", "confidence": 0.55}
            evidence["rule"] = "roof_with_limited_sky_openings"
        else:
            evidence["status"] = "ambiguous_geometry"
        landmark = None
        for index, origin, name in sorted(self.landmarks, key=lambda pair: (pair[1] - feet).mag()):
            distance = (origin - feet).mag()
            if distance > 384:
                break
            delta = origin + Vec(0, 0, 48) - eye
            hit = self.trace(eye, delta, max(0.01, delta.mag())) if delta.mag() > EPS else None
            if hit is None or hit.distance >= delta.mag() - 1:
                landmark = {"kind": "control_point", "index": index, "basis": "actor_bsp_landmark",
                            "distance_units": round(distance, 3), "confidence": 0.55,
                            "line_of_sight": True, "entity_lump_authenticated": False}
                if name is not None:
                    landmark["name"] = name
                break
        # Unknown context has no asset-derived landmark either.
        return environment, landmark if environment is not None else None, evidence
