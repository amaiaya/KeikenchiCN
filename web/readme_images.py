"""Render the README from the site's labels and time intervals, without point coordinates."""
from __future__ import annotations

import io
from datetime import datetime
from pathlib import Path

import numpy as np
from matplotlib import dates as mdates
from matplotlib.ticker import MaxNLocator
from matplotlib.backends.backend_agg import FigureCanvasAgg
from matplotlib.collections import PathCollection
from matplotlib.figure import Figure
from matplotlib.font_manager import FontProperties
from matplotlib.patches import Patch
from matplotlib.path import Path as Shape
from shapely.geometry.polygon import orient

import build_data as bd
from tracks import leaf_polygons, unpack_intervals, visible_counts

FONT = FontProperties(fname=str(Path(__file__).resolve().parents[1] / 'SourceHanSansCN-Bold.otf'))
MAP_DPI = 400
BLUE, ORANGE = '#2563eb', '#e8712d'
COLORS = ['#e84c3d', '#d58337', '#f3c218', '#30cc70', '#3598db', 'white']
LEGEND = ['住居（居住过）', '宿泊（住宿过）', '訪問（游玩过）',
          '接地（休息、换车等）', '通過（路过）', '未踏（没去过）']


def png(fig):
    output = io.BytesIO()
    FigureCanvasAgg(fig).print_png(output, pil_kwargs={'compress_level': 4})
    fig.clear()
    return output.getvalue()


def timeline(days, levels, counts):
    dates = [datetime.strptime(day, '%Y%m%d') for day in days]
    x = mdates.date2num(dates)
    duration = x[-1] - x[0]
    # Same scale as renderTimeline: equal relative changes have equal heights.
    series = []
    for values in (levels, counts):
        values = np.asarray(values, dtype=float)
        series.append((values - values[0]) / (values[0] or 1))
    low, high = np.min(series), np.max(series)
    pad = (high - low or 1) * .12
    fig = Figure(figsize=(12.8, 7.2), dpi=160, facecolor='white')
    ax = fig.add_axes([.097, .113, .785, .765])
    ax.set_xlim((x[0], x[-1]) if duration else (x[0] - .5, x[0] + .5))
    ax.set_ylim(low - pad, high + pad)
    ax.set_axisbelow(True)
    ax.grid(color='#dce3ed', linewidth=.9)
    for spine in ax.spines.values():
        spine.set_color('#c3cedc')

    # A grid line represents the same growth rate on both scales.
    base = float(levels[0])
    scale = base or 1
    locator = MaxNLocator(nbins=7, integer=True, steps=[1, 2, 2.5, 5, 10])
    ticks = locator.tick_values(*[base + scale * limit for limit in ax.get_ylim()])
    positions = (ticks - base) / scale
    point_ticks = counts[0] + positions * (counts[0] or 1)
    keep = ((positions >= low - pad) & (positions <= high + pad)
            & (ticks >= 0) & (point_ticks >= 0))
    positions, ticks, point_ticks = positions[keep], ticks[keep], point_ticks[keep]
    right = ax.twinx()
    right.set_ylim(ax.get_ylim())
    for spine in right.spines.values():
        spine.set_visible(False)
    step = point_ticks[1] - point_ticks[0] if len(point_ticks) > 1 else 1
    if step >= 1000:
        point_labels = [f'{n / 10000:,.1f}万' for n in point_ticks]
    else:
        digits = max(0, int(np.ceil(-np.log10(step))))
        point_labels = [f'{n:,.{digits}f}' for n in point_ticks]
    for axis, labels, color in [(ax, [f'{v:,.0f}' for v in ticks], BLUE),
                                (right, point_labels, ORANGE)]:
        axis.set_yticks(positions, labels, fontproperties=FONT, fontsize=12)
        axis.tick_params(axis='y', colors=color, length=5, width=1, pad=7)

    for y, color, name, value, side in [
            (series[1], ORANGE, '轨迹点数', counts[-1], 1),
            (series[0], BLUE, '世界等级', levels[-1], 0)]:
        ax.plot(x, y, color=color, lw=2.6, marker='o', ms=5.4, clip_on=False)
        ax.plot(x[-1], y[-1], 'o', color=color, ms=10, mec='white', mew=1.4,
                zorder=4, clip_on=False)
        ax.text(side, 1.055, f'{name}  {value:,}', transform=ax.transAxes,
                color=color, ha='right' if side else 'left', va='bottom',
                fontproperties=FONT, fontsize=17)

    # Calendar ticks are independent of the irregular intervals between snapshots.
    xticks = [x[-1]]
    if duration:
        calendar = mdates.AutoDateLocator(minticks=4, maxticks=8)
        interior = calendar.tick_values(dates[0], dates[-1])
        xticks = [x[0]]
        for t in interior:
            if t == int(t) and t - xticks[-1] >= duration * .11 and x[-1] - t >= duration * .135:
                xticks.append(t)
        xticks.append(x[-1])
    fmt = '%Y-%m' if duration >= 240 else '%m-%d'
    labels = [mdates.num2date(t).strftime(fmt) for t in xticks[:-1]]
    labels.append(dates[-1].strftime('%Y-%m-%d'))
    ax.set_xticks(xticks, labels, fontproperties=FONT, fontsize=12)
    ax.tick_params(axis='x', colors='#647184', pad=10, length=5, width=1)
    return png(fig)


def mercator(lat):
    # WGS84 Mercator, in longitude-equivalent degrees.
    s = np.sin(np.deg2rad(np.clip(lat, -85, 85)))
    e = .08181919084262
    return np.rad2deg(np.arctanh(s) - e * np.arctanh(e * s))


def overview(data, datasets, latest):
    paths = bd.collect_all_paths(datasets)
    entries = [(tuple(name.split()), label) for name, label in latest['entries']]
    labels = bd.effective_labels(entries, paths, {})
    for index, _ in latest['counts']:
        labels[index] = min(labels[index], 4)
    by_path = dict(zip(paths, labels))
    core = {ds['id'] for ds in bd.CORE}
    # Keep the original five regions, adding other datasets once visited.
    included = [ds for ds in datasets if ds.get('id') in core
                or any(by_path[p] < 5 for p in ds['paths'])]
    shapes, fills, shown = [], [], []
    for ds in included or datasets:
        shown.extend(by_path[p] for p in ds['paths'])
        for name, poly in leaf_polygons(data, ds):
            if poly.interiors:
                poly = orient(poly)
                rings = [Shape(np.asarray(r.coords)) for r in (poly.exterior, *poly.interiors)]
                shape = Shape.make_compound_path(*rings)
            else:
                shape = Shape(np.asarray(poly.exterior.coords))
            shapes.append(shape)
            fills.append(COLORS[by_path[name]])
    # Project in one pass and keep polygon holes as subpaths.
    xy = np.concatenate([s.vertices for s in shapes])
    west, south = xy.min(axis=0)
    east, north = xy.max(axis=0)
    dx, dy = (east - west) * .05, (north - south) * .05
    ymin, ymax = mercator([south - dy, north + dy])
    xy[:, 1] = mercator(xy[:, 1])
    start = 0
    for shape in shapes:
        shape.vertices = xy[start:start + len(shape.vertices)]
        start += len(shape.vertices)
    fig = Figure(figsize=(16, 16 * (ymax - ymin) / (east - west + 2 * dx)), dpi=MAP_DPI)
    ax = fig.add_axes([0, 0, 1, 1])
    ax.set_axis_off()
    ax.set_xlim(west - dx, east + dx)
    ax.set_ylim(ymin, ymax)
    ax.add_collection(PathCollection(shapes, facecolors=fills, edgecolors='#333942',
                                     linewidths=.14), autolim=False)
    level = latest['levels']['world'][0]
    counts = np.bincount(shown, minlength=6)
    handles = [Patch(facecolor=color, edgecolor='black', linewidth=.65,
                     label=f"{name.ljust(10, '　')} {n} 个区域")
               for color, name, n in zip(COLORS, LEGEND, counts)]
    legend = ax.legend(handles=handles, title=f'世界等级  {level}', loc='lower left',
                       frameon=False, prop=FontProperties(fname=FONT.get_file(), size=16),
                       title_fontproperties=FontProperties(fname=FONT.get_file(), size=21),
                       handleheight=1.2, borderpad=.65)
    legend.get_title().set_ha('left')
    legend._legend_box.align = 'left'
    return png(fig)


def render(root, manifest, dates, mask, *, include_map=True):
    days = manifest['dates']
    info = manifest['points']
    if info.get('dates', days) != days:
        raise ValueError('轨迹时间索引与日期不一致')
    counts = visible_counts(unpack_intervals(mask, len(days), info['count']), len(days))
    if counts[-1] != info.get('visible', info['count']):
        raise ValueError('最新一期的可见点数与清单不一致')
    levels = [dates[day]['levels']['world'][0] for day in days]
    images = root / 'docs/images'
    files = {images / 'timeline.png': timeline(days, levels, counts)}
    if include_map:
        files[images / 'overview.png'] = overview(root / 'web/data', manifest['datasets'], dates[days[-1]])
    return files


def refresh(root, *, include_map=True):
    from snapshots import publish, read
    data = root / 'web/data'
    files = render(root, read(data / 'manifest.json'), read(data / 'dates.json'),
                   (data / 'points_first.bin.gz').read_bytes(), include_map=include_map)
    publish(root, files)


if __name__ == '__main__':
    from snapshots import write_lock
    with write_lock(bd.PROJECT):
        refresh(bd.PROJECT)
