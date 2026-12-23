#!/usr/bin/env python3
"""Model the Route Animation drone, helicopter and plane in Blender, as glTF.

Writes one .glb per aircraft to packages/plugins/src/plugins/aircraft-models/,
which route-aircraft-models.ts loads. Run it with Blender's Python module
(`pip install bpy`), or inside Blender with `blender -b -P <this file>`:

    python scripts/build-aircraft-models.py             # all three
    python scripts/build-aircraft-models.py drone       # one of them
    python scripts/build-aircraft-models.py --preview   # also render .png views

Needs Blender 4.2 or newer (`surface_render_method`, `set_sharp_from_angle`).

The nose is along -Y and up is +Z here, which the glTF export turns into +Z and
+Y. Every aircraft is centred on its bounds and one unit long on its longest
side. The material named "Body" takes the marker colour.
"""

import json
import math
import os
import struct
import sys
import tempfile

import bpy

# bmesh and mathutils only exist once bpy is loaded.
# isort: split
import bmesh
from mathutils import Matrix, Vector

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "packages", "plugins", "src", "plugins", "aircraft-models")
PREVIEW = "--preview" in sys.argv
SPIN = []  # rotors of the aircraft being built
KINDS = [k for k in ("drone", "helicopter", "plane") if k in sys.argv] or [
    "drone",
    "helicopter",
    "plane",
]


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def material(name, rgb, rough=0.5, metal=0.0, alpha=1.0, emit=0.0):
    m = bpy.data.materials.get(name)
    if m:
        return m
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (*rgb, 1)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    b.inputs["Alpha"].default_value = alpha
    if emit:
        b.inputs["Emission Color"].default_value = (*rgb, 1)
        b.inputs["Emission Strength"].default_value = emit
    if alpha < 1:
        m.surface_render_method = "BLENDED"
    m.use_backface_culling = False
    return m


def mats():
    return {
        "body": material("Body", (0.86, 0.88, 0.90), 0.32),
        "panel": material("Panel", (0.60, 0.63, 0.67), 0.45),
        "glass": material("Glass", (0.025, 0.030, 0.040), 0.08, 0.1),
        "dark": material("Dark", (0.045, 0.048, 0.055), 0.55),
        "metal": material("Metal", (0.32, 0.33, 0.35), 0.35, 0.6),
        "disc": material("RotorDisc", (0.80, 0.83, 0.87), 0.6, 0, 0.24),
        "blur": material("RotorBlur", (0.06, 0.06, 0.07), 0.6, 0, 0.30),
        "red": material("LightRed", (1.0, 0.05, 0.04), 0.4, 0, 1, 2.5),
        "green": material("LightGreen", (0.03, 0.95, 0.25), 0.4, 0, 1, 2.5),
        "accent": material("Accent", (0.02, 0.22, 0.62), 0.35),
    }


def obj(name, bm, mat_list, smooth=35):
    me = bpy.data.meshes.new(name)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(me)
    bm.free()
    for m in mat_list:
        me.materials.append(m)
    o = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(o)
    for p in me.polygons:
        p.use_smooth = True
    me.set_sharp_from_angle(angle=math.radians(smooth))
    return o


def catmull(vals, t):
    """Smooth interpolation through (t, value...) keys."""
    i = max(
        0,
        min(
            len(vals) - 2,
            next((k for k in range(len(vals) - 1) if t <= vals[k + 1][0]), len(vals) - 2),
        ),
    )
    a, b = vals[max(0, i - 1)], vals[i]
    c, d = vals[i + 1], vals[min(len(vals) - 1, i + 2)]
    u = 0 if c[0] == b[0] else (t - b[0]) / (c[0] - b[0])
    out = []
    for k in range(1, len(b)):
        m0 = 0 if c[0] == a[0] else (c[k] - a[k]) / (c[0] - a[0]) * (c[0] - b[0])
        m1 = 0 if d[0] == b[0] else (d[k] - b[k]) / (d[0] - b[0]) * (c[0] - b[0])
        out.append(
            (2 * u**3 - 3 * u**2 + 1) * b[k]
            + (u**3 - 2 * u**2 + u) * m0
            + (-2 * u**3 + 3 * u**2) * c[k]
            + (u**3 - u**2) * m1
        )
    return out


def loft(name, keys, paint, mat_list, rows=16, ring=16, power=2.4, cuts=()):
    """Body through cross sections (y, half width, top, bottom, centre z); superellipse rings.

    paint(y, elevation) -> material index; elevation is 0 at the sides, 90 on top, -90 below.
    cuts are the y where the paint changes: a ring runs along each, so its edge is sharp.
    """
    bm = bmesh.new()
    y0, y1 = keys[0][0], keys[-1][0]
    # more rows near the two ends, where the shape closes
    ys = [y0 + (y1 - y0) * (0.5 - 0.5 * math.cos(math.pi * r / rows)) for r in range(rows + 1)]
    ys = sorted([y for y in ys if all(abs(y - c) > 0.015 for c in cuts)] + list(cuts))
    grid = []
    for y in ys:
        w, top, bot, cz = catmull(keys, y)
        w, top, bot = max(w, 0.0008), max(top, 0.0008), max(bot, 0.0008)
        row = []
        for s in range(ring):
            a = 2 * math.pi * s / ring
            c, d = math.cos(a), math.sin(a)
            x = math.copysign(abs(c) ** (2 / power), c) * w
            z = math.copysign(abs(d) ** (2 / power), d) * (top if d > 0 else bot)
            row.append(bm.verts.new((x, y, cz + z)))
        grid.append(row)
    for r in range(len(ys) - 1):
        for s in range(ring):
            q = (grid[r][s], grid[r][(s + 1) % ring], grid[r + 1][(s + 1) % ring], grid[r + 1][s])
            f = bm.faces.new(q)
            c = f.calc_center_median()
            a = math.degrees(2 * math.pi * (s + 0.5) / ring)
            e = (
                a if a <= 90 else 180 - a if a <= 270 else a - 360
            )  # -90 below, 0 at the sides, 90 on top
            f.material_index = paint(c.y, e)
    bm.faces.new(grid[0])
    bm.faces.new(grid[-1])
    return obj(name, bm, mat_list, 60)


def beam(name, a, b, r0, r1, mat, sides=10, flat=1.0):
    """Tapered round (or flattened) beam from a to b."""
    a, b = Vector(a), Vector(b)
    d = (b - a).normalized()
    side = d.cross(Vector((0, 0, 1)))
    side = side.normalized() if side.length > 1e-4 else Vector((1, 0, 0))
    up = side.cross(d).normalized()
    bm = bmesh.new()
    rings = []
    for p, r in ((a, r0), (b, r1)):
        rings.append(
            [
                bm.verts.new(
                    p
                    + side * math.cos(2 * math.pi * k / sides) * r
                    + up * math.sin(2 * math.pi * k / sides) * r * flat
                )
                for k in range(sides)
            ]
        )
    for k in range(sides):
        bm.faces.new(
            (rings[0][k], rings[0][(k + 1) % sides], rings[1][(k + 1) % sides], rings[1][k])
        )
    bm.faces.new(rings[0])
    bm.faces.new(rings[1])
    return obj(name, bm, [mat], 40)


def tube(name, pts, r, mat, sides=8):
    """Bent tube through points."""
    pts = [Vector(p) for p in pts]
    bm = bmesh.new()
    rings = []
    for i, p in enumerate(pts):
        d = (pts[min(i + 1, len(pts) - 1)] - pts[max(i - 1, 0)]).normalized()
        s = d.cross(Vector((1, 0, 0)))
        s = s.normalized() if s.length > 0.05 else d.cross(Vector((0, 0, 1))).normalized()
        u = s.cross(d).normalized()
        rings.append(
            [
                bm.verts.new(
                    p
                    + s * math.cos(2 * math.pi * k / sides) * r
                    + u * math.sin(2 * math.pi * k / sides) * r
                )
                for k in range(sides)
            ]
        )
    for i in range(len(rings) - 1):
        for k in range(sides):
            bm.faces.new(
                (
                    rings[i][k],
                    rings[i][(k + 1) % sides],
                    rings[i + 1][(k + 1) % sides],
                    rings[i + 1][k],
                )
            )
    bm.faces.new(rings[0])
    bm.faces.new(rings[-1])
    return obj(name, bm, [mat], 50)


def lathe(name, profile, centre, mat, axis="Z", sides=24):
    """Turn (radius, height) pairs around an axis through centre."""
    bm = bmesh.new()
    turn = {
        "Z": Matrix.Identity(3),
        "X": Matrix.Rotation(math.pi / 2, 3, "Y"),
        "Y": Matrix.Rotation(math.pi / 2, 3, "X"),
    }[axis]
    rings = []
    for r, h in profile:
        r = max(r, 0.0004)
        rings.append(
            [
                bm.verts.new(
                    Vector(centre)
                    + turn
                    @ Vector(
                        (
                            r * math.cos(2 * math.pi * k / sides),
                            r * math.sin(2 * math.pi * k / sides),
                            h,
                        )
                    )
                )
                for k in range(sides)
            ]
        )
    for i in range(len(rings) - 1):
        for k in range(sides):
            bm.faces.new(
                (
                    rings[i][k],
                    rings[i][(k + 1) % sides],
                    rings[i + 1][(k + 1) % sides],
                    rings[i + 1][k],
                )
            )
    bm.faces.new(rings[0])
    bm.faces.new(rings[-1])
    return obj(name, bm, [mat], 40)


def ball(name, centre, r, mat, seg=14):
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=seg, v_segments=max(6, seg // 2), radius=r)
    bmesh.ops.translate(bm, verts=bm.verts, vec=centre)
    return obj(name, bm, [mat], 80)


def rotor(name, centre, radius, blades, phase, m, axis="Z", chord=0.10, smear=24):
    """Spinning rotor: a faint disc, and for each blade a darker smear behind its leading edge."""
    turn = {
        "Z": Matrix.Identity(3),
        "X": Matrix.Rotation(math.pi / 2, 3, "Y"),
        "Y": Matrix.Rotation(math.pi / 2, 3, "X"),
    }[axis]

    def at(r, a, h):
        return turn @ Vector((r * math.cos(a), r * math.sin(a), h))

    parts = []
    n = 48
    bm = bmesh.new()
    mid = bm.verts.new(at(0, 0, 0))
    rim = [bm.verts.new(at(radius, 2 * math.pi * k / n, 0)) for k in range(n)]
    for k in range(n):
        bm.faces.new((mid, rim[k], rim[(k + 1) % n]))
    parts.append(obj(name + "Disc", bm, [m["disc"]], 80))
    bm = bmesh.new()
    lift = radius * 0.012
    for b in range(blades):
        a0 = math.radians(phase) + 2 * math.pi * b / blades
        steps = 6
        prev = None
        for k in range(steps + 1):
            a = a0 - math.radians(smear) * k / steps
            cur = (
                bm.verts.new(at(radius * 0.08, a, lift)),
                bm.verts.new(at(radius * 0.99, a, lift)),
            )
            if prev:
                bm.faces.new((prev[0], prev[1], cur[1], cur[0]))
            prev = cur
    parts.append(obj(name + "Blur", bm, [m["blur"]], 80))
    bm = bmesh.new()
    for b in range(blades):
        a0 = math.radians(phase) + 2 * math.pi * b / blades
        w = radius * chord / 2
        t = Vector((-math.sin(a0), math.cos(a0), 0))
        d = Vector((math.cos(a0), math.sin(a0), 0))
        pts = []
        for r, s in ((0.06, 0.55), (0.30, 1.0), (0.80, 0.85), (0.985, 0.45)):
            for e in (-1, 1):
                for h in (0.004, 0.016):
                    pts.append(
                        bm.verts.new(
                            turn
                            @ (
                                d * r * radius
                                + t * w * s * e
                                + Vector((0, 0, radius * (h + 0.012)))
                            )
                        )
                    )
        for i in range(3):
            o = i * 4
            for q in ((0, 1, 5, 4), (2, 6, 7, 3), (0, 4, 6, 2), (1, 3, 7, 5)):
                bm.faces.new([pts[o + j] for j in q])
        bm.faces.new([pts[j] for j in (0, 2, 3, 1)])
        bm.faces.new([pts[12 + j] for j in (0, 1, 3, 2)])
    parts.append(obj(name + "Blades", bm, [m["dark"]], 30))
    SPIN.append(
        {"parts": parts, "centre": Vector(centre), "axis": axis, "turn": 1 if len(SPIN) % 2 else -1}
    )


def wing(name, sections, mat, tip=None, n=14):
    """Aerofoil surface through sections: (x, y leading edge, z, chord, thickness, vertical?)."""
    bm = bmesh.new()
    prof = []  # upper side, from the trailing edge to the leading edge
    for k in range(n + 1):
        u = 0.5 + 0.5 * math.cos(math.pi * k / n)
        thickness = (
            0.2969 * math.sqrt(u) - 0.126 * u - 0.3516 * u**2 + 0.2843 * u**3 - 0.1036 * u**4
        )
        prof.append((u, thickness))
    loop = prof + [(u, -0.6 * h) for u, h in reversed(prof[1:-1])]
    rings = []
    for x, y, z, chord, thick, vert in sections:
        k = thick / 0.12
        rings.append(
            [
                bm.verts.new(
                    (
                        x + (h * chord * k if vert else 0),
                        y + u * chord,
                        z + (0 if vert else h * chord * k),
                    )
                )
                for u, h in loop
            ]
        )
    m = len(loop)
    for i in range(len(rings) - 1):
        for k in range(m):
            bm.faces.new(
                (rings[i][k], rings[i][(k + 1) % m], rings[i + 1][(k + 1) % m], rings[i + 1][k])
            )
    bm.faces.new(rings[0])
    bm.faces.new(rings[-1])
    return obj(name, bm, [mat], 50)


# --------------------------------------------------------------------------- drone


def drone():
    m = mats()
    # Nose at -Y. (y, half width, top, bottom, centre z)
    keys = [
        (-0.500, 0.050, 0.030, 0.030, 0.010),
        (-0.455, 0.120, 0.075, 0.060, 0.010),
        (-0.330, 0.172, 0.125, 0.082, 0.012),
        (-0.120, 0.196, 0.160, 0.095, 0.014),
        (0.120, 0.196, 0.158, 0.095, 0.014),
        (0.330, 0.168, 0.122, 0.084, 0.012),
        (0.450, 0.128, 0.080, 0.064, 0.010),
        (0.500, 0.085, 0.048, 0.044, 0.008),
    ]

    def paint(y, e):
        if e > 52 and (-0.375 < y < -0.255 or -0.190 < y < 0.110 or 0.215 < y < 0.285):
            return 1  # front window, canopy, rear slot
        return 2 if y > 0.435 or e < -38 else 0

    loft(
        "Body",
        keys,
        paint,
        [m["body"], m["glass"], m["panel"]],
        rows=20,
        ring=32,
        power=2.7,
        cuts=(-0.375, -0.255, -0.190, 0.110, 0.215, 0.285, 0.435),
    )
    for sx in (-1, 1):
        for sy in (-1, 1):
            root = (0.135 * sx, 0.175 * sy, 0.030)
            tip = (0.800 * sx, 0.560 * sy, 0.075)
            beam("Arm", root, tip, 0.050, 0.030, m["body"], 14, 0.72)
            lathe(
                "ArmRing",
                [(0.040, -0.012), (0.046, -0.006), (0.046, 0.006), (0.040, 0.012)],
                (0.235 * sx, 0.233 * sy, 0.037),
                m["dark"],
                "Z",
                10,
            )
            cx, cy = 0.835 * sx, 0.580 * sy
            lathe(
                "Motor",
                [
                    (0.040, -0.030),
                    (0.062, -0.018),
                    (0.066, 0.030),
                    (0.066, 0.085),
                    (0.056, 0.112),
                    (0.020, 0.124),
                    (0.016, 0.150),
                ],
                (cx, cy, 0.050),
                m["dark"],
                "Z",
                14,
            )
            lathe(
                "MotorRing",
                [(0.0665, 0.040), (0.0685, 0.046), (0.0685, 0.058), (0.0665, 0.064)],
                (cx, cy, 0.050),
                m["metal"],
                "Z",
                14,
            )
            beam(
                "Leg",
                (cx, cy, 0.030),
                (cx + 0.020 * sx, cy + 0.045 * sy, -0.175),
                0.022,
                0.014,
                m["dark"],
                8,
            )
            ball("Foot", (cx + 0.020 * sx, cy + 0.045 * sy, -0.180), 0.022, m["dark"], 8)
            ball(
                "Light",
                (cx + 0.018 * sx, cy + 0.066 * 0.95 * (1 if sy > 0 else -1), 0.075),
                0.026,
                m["red"] if sx > 0 else m["green"],
                8,
            )
            rotor(
                "Prop", (cx, cy, 0.200), 0.400, 2, 38 + 64 * (sx * sy) + 20 * sy, m, "Z", 0.13, 30
            )
    # camera on a gimbal under the nose
    beam("GimbalArm", (0, -0.360, -0.060), (0, -0.400, -0.110), 0.020, 0.016, m["metal"], 10)
    lathe(
        "CameraBody",
        [(0.030, -0.050), (0.046, -0.044), (0.050, 0.0), (0.046, 0.044), (0.030, 0.050)],
        (0, -0.415, -0.130),
        m["dark"],
        "X",
        14,
    )
    lathe(
        "Lens",
        [(0.032, 0.0), (0.032, 0.030), (0.026, 0.036), (0.012, 0.036)],
        (0, -0.440, -0.130),
        m["glass"],
        "Y",
        14,
    )
    ball("Beacon", (0, 0.330, 0.128), 0.017, m["red"], 8)


# --------------------------------------------------------------------------- helicopter


def helicopter():
    m = mats()
    keys = [
        (-1.000, 0.030, 0.030, 0.030, -0.080),
        (-0.960, 0.130, 0.110, 0.095, -0.070),
        (-0.850, 0.235, 0.215, 0.165, -0.050),
        (-0.650, 0.310, 0.325, 0.225, -0.020),
        (-0.350, 0.340, 0.375, 0.250, 0.000),
        (0.000, 0.335, 0.375, 0.250, 0.000),
        (0.300, 0.280, 0.320, 0.205, 0.030),
        (0.560, 0.165, 0.200, 0.110, 0.095),
        (0.800, 0.090, 0.105, 0.070, 0.140),
        (1.300, 0.060, 0.066, 0.052, 0.185),
        (1.780, 0.040, 0.044, 0.038, 0.225),
        (1.860, 0.022, 0.026, 0.022, 0.232),
    ]

    def paint(y, e):
        if -0.955 < y < -0.300 and e > -8:
            if -0.520 < y < -0.480 or (e > 68 and y > -0.620):
                return 0  # door post, roof
            return 1  # windscreen and front doors
        if 7 < e < 46 and -0.225 < y < 0.110:
            return 1  # cabin window
        if -23 < e < -8 and y > -0.900:
            return 2  # stripe
        return 3 if e < -45 else 0

    loft(
        "Fuselage",
        keys,
        paint,
        [m["body"], m["glass"], m["accent"], m["panel"]],
        rows=26,
        ring=32,
        power=2.5,
        cuts=(-0.955, -0.900, -0.620, -0.520, -0.480, -0.300, -0.225, 0.110),
    )
    # engine cowling and exhausts
    ck = [
        (-0.330, 0.060, 0.030, 0.050, 0.330),
        (-0.250, 0.150, 0.110, 0.050, 0.335),
        (0.000, 0.190, 0.160, 0.050, 0.335),
        (0.300, 0.165, 0.130, 0.060, 0.315),
        (0.520, 0.090, 0.060, 0.050, 0.275),
        (0.580, 0.040, 0.030, 0.030, 0.255),
    ]
    loft(
        "Cowling",
        ck,
        lambda y, e: 1 if y < -0.255 or (0.05 < y < 0.20 and 8 < e < 40) else 0,
        [m["body"], m["dark"]],
        rows=12,
        ring=24,
        power=2.6,
        cuts=(-0.255, 0.050, 0.200),
    )
    for sx in (-1, 1):
        beam(
            "Exhaust",
            (0.110 * sx, 0.360, 0.385),
            (0.190 * sx, 0.500, 0.420),
            0.040,
            0.046,
            m["dark"],
            16,
        )
    # mast, hub and main rotor
    lathe(
        "Mast",
        [(0.050, 0.0), (0.040, 0.030), (0.028, 0.060), (0.028, 0.190)],
        (0, 0.020, 0.470),
        m["metal"],
        "Z",
        18,
    )
    lathe(
        "Hub",
        [(0.030, 0.0), (0.085, 0.015), (0.095, 0.040), (0.070, 0.062), (0.020, 0.075)],
        (0, 0.020, 0.640),
        m["dark"],
        "Z",
        24,
    )
    rotor("Main", (0, 0.020, 0.675), 1.780, 4, 28, m, "Z", 0.055, 17)
    # tail
    wing(
        "Fin",
        [(0.0, 1.700, 0.200, 0.340, 0.11, True), (0.0, 1.860, 0.620, 0.200, 0.10, True)],
        m["body"],
    )
    wing(
        "FinTip",
        [(0.0, 1.855, 0.605, 0.205, 0.12, True), (0.0, 1.870, 0.660, 0.170, 0.10, True)],
        m["accent"],
    )
    wing(
        "Ventral",
        [(0.0, 1.720, 0.200, 0.230, 0.10, True), (0.0, 1.830, 0.020, 0.120, 0.09, True)],
        m["body"],
    )
    for sx in (-1, 1):
        wing(
            "Stabiliser",
            [
                (0.030 * sx, 1.280, 0.195, 0.190, 0.10, False),
                (0.400 * sx, 1.320, 0.195, 0.140, 0.10, False),
            ],
            m["body"],
        )
        wing(
            "EndPlate",
            [
                (0.402 * sx, 1.290, 0.130, 0.200, 0.08, True),
                (0.402 * sx, 1.320, 0.310, 0.150, 0.08, True),
            ],
            m["accent"],
        )
    lathe(
        "TailHub",
        [(0.034, 0.0), (0.034, 0.060), (0.020, 0.090)],
        (0.020, 1.930, 0.480),
        m["dark"],
        "X",
        16,
    )
    rotor("Tail", (0.115, 1.930, 0.480), 0.300, 2, 60, m, "X", 0.14, 34)
    # skids
    for sx in (-1, 1):
        x = 0.370 * sx
        tube(
            "Skid",
            [
                (x, -0.920, -0.400),
                (x, -0.870, -0.455),
                (x, -0.790, -0.478),
                (x, -0.600, -0.480),
                (x, 0.420, -0.480),
                (x, 0.470, -0.472),
            ],
            0.022,
            m["dark"],
            12,
        )
        for y in (-0.470, 0.150):
            tube(
                "Strut",
                [
                    (0.120 * sx, y, -0.215),
                    (0.230 * sx, y, -0.255),
                    (0.320 * sx, y, -0.340),
                    (x, y, -0.470),
                ],
                0.020,
                m["dark"],
                12,
            )
        beam(
            "Handle",
            (0.345 * sx, -0.330, -0.005),
            (0.345 * sx, -0.270, -0.005),
            0.009,
            0.009,
            m["dark"],
            8,
        )
        ball("Light", (0.415 * sx, 1.330, 0.215), 0.020, m["red"] if sx > 0 else m["green"], 8)
    ball("Beacon", (0, 0.700, 0.262), 0.024, m["red"], 8)
    ball("Landing", (0, -0.900, -0.175), 0.034, m["metal"], 8)


# --------------------------------------------------------------------------- plane


def plane():
    m = mats()
    # A high-wing light aircraft; nose at -Y.
    keys = [
        (-1.050, 0.120, 0.115, 0.125, -0.040),
        (-1.010, 0.160, 0.140, 0.155, -0.040),
        (-0.800, 0.195, 0.165, 0.195, -0.035),
        (-0.560, 0.215, 0.190, 0.215, -0.025),
        (-0.380, 0.230, 0.330, 0.225, -0.010),
        (-0.180, 0.235, 0.385, 0.225, 0.000),
        (0.150, 0.230, 0.380, 0.215, 0.005),
        (0.420, 0.190, 0.285, 0.170, 0.030),
        (0.750, 0.130, 0.160, 0.110, 0.070),
        (1.200, 0.075, 0.085, 0.065, 0.110),
        (1.620, 0.035, 0.045, 0.035, 0.140),
        (1.680, 0.015, 0.020, 0.015, 0.145),
    ]

    def paint(y, e):
        if -0.545 < y < -0.300 and 30 < e < 87:
            return 1  # windscreen
        if 22 < e < 54 and (-0.265 < y < -0.040 or 0.010 < y < 0.330):
            return 1  # side windows
        return 2 if -8 < e < 8 and y > -0.990 else 0

    loft(
        "Fuselage",
        keys,
        paint,
        [m["body"], m["glass"], m["accent"]],
        rows=24,
        ring=32,
        power=2.6,
        cuts=(-0.990, -0.545, -0.300, -0.265, -0.040, 0.010, 0.330),
    )
    loft(
        "Spinner",
        [
            (-1.215, 0.004, 0.004, 0.004, -0.035),
            (-1.180, 0.050, 0.050, 0.050, -0.035),
            (-1.120, 0.085, 0.085, 0.085, -0.035),
            (-1.045, 0.100, 0.100, 0.100, -0.035),
        ],
        lambda *a: 0,
        [m["accent"]],
        rows=8,
        ring=20,
        power=2.0,
    )
    for sx in (-1, 1):
        beam(
            "Intake",
            (0.095 * sx, -1.056, -0.020),
            (0.095 * sx, -1.030, -0.020),
            0.036,
            0.036,
            m["dark"],
            16,
        )
    rotor("Prop", (0, -1.115, -0.035), 0.430, 2, 55, m, "Y", 0.15, 34)
    for sx in (-1, 1):
        wing(
            "Wing",
            [
                (0.0, -0.330, 0.365, 0.480, 0.13, False),
                (0.900 * sx, -0.330, 0.385, 0.470, 0.13, False),
                (1.700 * sx, -0.270, 0.410, 0.330, 0.11, False),
                (1.775 * sx, -0.215, 0.425, 0.230, 0.08, False),
            ],
            m["body"],
        )
        wing(
            "WingTip",
            [
                (1.640 * sx, -0.277, 0.4085, 0.344, 0.125, False),
                (1.710 * sx, -0.268, 0.4112, 0.328, 0.118, False),
                (1.785 * sx, -0.212, 0.4255, 0.226, 0.090, False),
            ],
            m["accent"],
        )
        beam(
            "WingStrut",
            (0.215 * sx, -0.200, -0.110),
            (0.900 * sx, -0.170, 0.360),
            0.024,
            0.020,
            m["body"],
            12,
            0.5,
        )
        wing(
            "Tailplane",
            [
                (0.020 * sx, 1.360, 0.155, 0.300, 0.10, False),
                (0.560 * sx, 1.420, 0.160, 0.210, 0.09, False),
            ],
            m["body"],
        )
        ball("Light", (1.785 * sx, -0.110, 0.428), 0.024, m["red"] if sx > 0 else m["green"], 8)
        # main gear with a wheel fairing
        beam(
            "Gear",
            (0.090 * sx, 0.080, -0.120),
            (0.405 * sx, 0.100, -0.400),
            0.030,
            0.020,
            m["body"],
            12,
            0.5,
        )
        lathe(
            "Wheel",
            [(0.050, -0.030), (0.085, -0.026), (0.092, 0.0), (0.085, 0.026), (0.050, 0.030)],
            (0.425 * sx, 0.100, -0.430),
            m["dark"],
            "X",
            16,
        )
        loft(
            "Fairing",
            [
                (-0.060, 0.004, 0.004, 0.004, -0.405),
                (0.000, 0.036, 0.055, 0.030, -0.405),
                (0.100, 0.044, 0.070, 0.036, -0.405),
                (0.220, 0.026, 0.040, 0.024, -0.405),
                (0.290, 0.004, 0.004, 0.004, -0.400),
            ],
            lambda *a: 0,
            [m["body"]],
            rows=8,
            ring=12,
        ).location.x = 0.425 * sx
    wing(
        "Fin",
        [
            (0.0, 1.080, 0.150, 0.560, 0.08, True),
            (0.0, 1.300, 0.280, 0.380, 0.09, True),
            (0.0, 1.500, 0.640, 0.230, 0.09, True),
        ],
        m["body"],
    )
    wing(
        "FinTip",
        [(0.0, 1.463, 0.575, 0.257, 0.11, True), (0.0, 1.503, 0.648, 0.225, 0.10, True)],
        m["accent"],
    )
    beam("NoseStrut", (0, -0.820, -0.200), (0, -0.860, -0.400), 0.022, 0.018, m["metal"], 12)
    lathe(
        "NoseWheel",
        [(0.040, -0.024), (0.068, -0.020), (0.074, 0.0), (0.068, 0.020), (0.040, 0.024)],
        (0, -0.865, -0.440),
        m["dark"],
        "X",
        16,
    )
    ball("Beacon", (0, 1.560, 0.665), 0.020, m["red"], 8)


# --------------------------------------------------------------------------- output


def join(objs, name):
    """One object from many, solid materials first so the see-through ones are drawn over them."""
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    # Joining puts the active object's materials first.
    solid = next(o for o in objs if o.data.materials[0].surface_render_method != "BLENDED")
    bpy.context.view_layer.objects.active = solid
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    if len(objs) > 1:
        bpy.ops.object.join()
    o = bpy.context.view_layer.objects.active
    o.name = o.data.name = name
    return o


def spin(path, rotors):
    """Give every rotor node one full turn in half a second, as a looping glTF animation.

    A rotation by angle a is the quaternion (axis * sin(a / 2), cos(a / 2)), so
    the half angle h below runs to pi for one seamless full turn.

    Args:
        path: The exported .glb file, rewritten in place.
        rotors: (node name, Blender axis, direction +1 or -1) per rotor.
    """
    with open(path, "rb") as f:
        raw = f.read()
    n = struct.unpack("<I", raw[12:16])[0]
    doc = json.loads(raw[20 : 20 + n])
    blob = bytearray(raw[28 + n :][: struct.unpack("<I", raw[20 + n : 24 + n])[0]])

    def accessor(values, kind, width):
        while len(blob) % 4:
            blob.append(0)
        data = struct.pack(f"<{len(values)}f", *values)
        doc["bufferViews"].append({"buffer": 0, "byteOffset": len(blob), "byteLength": len(data)})
        blob.extend(data)
        a = {
            "bufferView": len(doc["bufferViews"]) - 1,
            "componentType": 5126,
            "count": len(values) // width,
            "type": kind,
        }
        if kind == "SCALAR":
            a["min"], a["max"] = [min(values)], [max(values)]
        doc["accessors"].append(a)
        return len(doc["accessors"]) - 1

    steps = 4
    time = accessor([0.5 * k / steps for k in range(steps + 1)], "SCALAR", 1)
    samplers, channels, turns = [], [], {}
    for name, axis, way in rotors:
        node = next(i for i, d in enumerate(doc["nodes"]) if d.get("name") == name)
        # Blender X, Y, Z are glTF X, -Z, Y
        v = {"X": (1, 0, 0), "Y": (0, 0, -1), "Z": (0, 1, 0)}[axis]
        key = (axis, way)
        if key not in turns:
            q = []
            for k in range(steps + 1):
                h = way * math.pi * k / steps
                q += [v[0] * math.sin(h), v[1] * math.sin(h), v[2] * math.sin(h), math.cos(h)]
            samplers.append(
                {"input": time, "interpolation": "LINEAR", "output": accessor(q, "VEC4", 4)}
            )
            turns[key] = len(samplers) - 1
        channels.append({"sampler": turns[key], "target": {"node": node, "path": "rotation"}})
    doc["animations"] = [{"name": "Rotors", "samplers": samplers, "channels": channels}]
    doc["asset"]["generator"] = "scripts/build-aircraft-models.py (Blender)"
    while len(blob) % 4:
        blob.append(0)
    doc["buffers"][0]["byteLength"] = len(blob)
    text = json.dumps(doc, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    with open(path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, 28 + len(text) + len(blob)))
        f.write(
            struct.pack("<I4s", len(text), b"JSON")
            + text
            + struct.pack("<I4s", len(blob), b"BIN\0")
            + blob
        )


def finish(kind):
    """Centre the aircraft on its bounds, scale the longest side to 1 and export it."""
    moving = {o for r in SPIN for o in r["parts"]}
    hull = join(
        [o for o in bpy.context.scene.objects if o.type == "MESH" and o not in moving], "Airframe"
    )
    rotors = []
    for i, r in enumerate(SPIN):
        o = join(r["parts"], f"Rotor{i + 1}")
        o.location = r["centre"]
        rotors.append((o, r["axis"], r["turn"]))
    vs = [v.co for v in hull.data.vertices] + [
        o.location + v.co for o, _, _ in rotors for v in o.data.vertices
    ]
    lo = Vector(min(v[i] for v in vs) for i in range(3))
    hi = Vector(max(v[i] for v in vs) for i in range(3))
    k = 1 / max(hi - lo)
    mid = (lo + hi) / 2
    hull.data.transform(Matrix.Scale(k, 4) @ Matrix.Translation(-mid))
    for o, _, _ in rotors:
        o.data.transform(Matrix.Scale(k, 4))
        o.location = (o.location - mid) * k
    bpy.context.view_layer.update()
    bpy.ops.object.select_all(action="SELECT")
    path = f"{OUT}/{kind}.glb"
    bpy.ops.export_scene.gltf(
        filepath=path,
        export_format="GLB",
        use_selection=True,
        export_yup=True,
        export_texcoords=False,
        export_animations=False,
    )
    spin(path, [(o.name, a, w) for o, a, w in rotors])
    tris = sum(
        len(p.vertices) - 2 for o in [hull] + [r[0] for r in rotors] for p in o.data.polygons
    )
    print(
        kind,
        "size",
        [round(v * k, 3) for v in (hi - lo)],
        "tris",
        tris,
        "bytes",
        os.path.getsize(path),
    )


def preview(kind):
    scn = bpy.context.scene
    scn.render.engine = "CYCLES"
    scn.cycles.samples = 16
    scn.cycles.use_denoising = False
    scn.render.resolution_x, scn.render.resolution_y = 760, 520
    w = bpy.data.worlds.new("W")
    scn.world = w
    w.use_nodes = True
    w.node_tree.nodes["Background"].inputs[0].default_value = (0.42, 0.55, 0.42, 1)
    w.node_tree.nodes["Background"].inputs[1].default_value = 0.7
    sun = bpy.data.objects.new("Sun", bpy.data.lights.new("Sun", "SUN"))
    sun.data.energy = 3.5
    sun.rotation_euler = (math.radians(35), math.radians(20), 0)
    scn.collection.objects.link(sun)
    cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
    scn.collection.objects.link(cam)
    scn.camera = cam
    cam.data.lens = 60
    scn.view_settings.view_transform = "Standard"
    for name, (az, el) in {"behind": (0, 30), "front": (145, 18), "side": (90, 12)}.items():
        a, e, d = math.radians(az), math.radians(el), 2.35
        cam.location = (
            math.sin(a) * math.cos(e) * d,
            math.cos(a) * math.cos(e) * d,
            math.sin(e) * d,
        )
        cam.rotation_euler = (-Vector(cam.location)).to_track_quat("-Z", "Y").to_euler()
        scn.render.filepath = os.path.join(tempfile.gettempdir(), f"{kind}-{name}.png")
        bpy.ops.render.render(write_still=True)


def main():
    """Build every requested aircraft, and render previews with --preview."""
    for kind in KINDS:
        reset()
        SPIN.clear()
        globals()[kind]()
        finish(kind)
        if PREVIEW:
            preview(kind)


if __name__ == "__main__":
    main()
