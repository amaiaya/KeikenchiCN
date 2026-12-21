"""Synthetic files only. No personal snapshots or production writes."""
import gzip
import io
import os
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile
import zlib

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_data as bd
import readme_images
import serve
import snapshots
import tracks


def fwss(mask=128):
    tile = 256 * 512 + 256
    name = 'abcd' + ''.join('olhwjsktri'[int(d)] for d in str(tile)) + 'ee'
    data = io.BytesIO()
    with zipfile.ZipFile(data, 'w') as archive:
        header = struct.pack('<H', 1) + bytes(32766)
        archive.writestr('Model/*/' + name, zlib.compress(header + bytes([mask]) + bytes(514)))
    return data.getvalue()


class TrackTests(unittest.TestCase):
    def test_v1_disappear_return_and_more_than_255_nodes(self):
        key = tracks.read_fwss(fwss())
        lon, lat = tracks.coordinates(key)
        self.assertEqual((lon[0], lat[0]), (0, 0))
        keys = np.array([0, key[0], key[0] + 1, tracks.GRID**2 - 1])
        points, _ = tracks.pack_tracks(keys, np.zeros((4, 2), dtype='<u2'))
        old = gzip.compress(b'KZFI\x01' + struct.pack('<I', 4) + bytes([0, 1, 2, 254]))
        keys, spans = tracks.unpack_tracks(points, old, 255)
        initial = keys.copy()
        keys, spans, added, removed = tracks.append_tracks(keys, spans, key, 255)
        self.assertEqual((added, removed), (0, 3))
        keys, spans, added, removed = tracks.append_tracks(keys, spans, initial, 256)
        self.assertEqual((added, removed), (3, 0))
        keys, spans = tracks.unpack_tracks(*tracks.pack_tracks(keys, spans), 257)
        self.assertEqual(tracks.visible_counts(spans, 257)[-3:].tolist(), [4, 1, 4])
        for day, expected in [(0, initial[:1]), (254, initial), (255, key), (256, initial)]:
            np.testing.assert_array_equal(keys[(spans[:, 0] <= day) & (day < spans[:, 1])], expected)
        with self.assertRaises(ValueError):
            tracks.append_tracks(keys, spans, key, 65535)

    def test_invalid_and_empty(self):
        for blob in [b'not fwss', fwss(0), fwss()[:-30]]:
            with self.assertRaises(ValueError):
                tracks.read_fwss(blob)
        for day in ['20260229', '../0', '20260101', '20251231']:
            with self.assertRaises(ValueError):
                snapshots.validate_day(day, '20260101')

    def test_staged_write_rollback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            first, second = root / 'a', root / 'b'
            first.write_bytes(b'old')
            replace = os.replace

            def fail(source, target):
                if target == second:
                    raise OSError('simulated')
                replace(source, target)

            with patch('snapshots.os.replace', fail), self.assertRaises(OSError):
                snapshots.publish(root, {first: b'new', second: b'next'})
            self.assertEqual(first.read_bytes(), b'old')
            self.assertFalse(second.exists())


class ChartTests(unittest.TestCase):
    def test_grid_aligns_both_axes_and_preserves_final_date(self):
        with patch.object(readme_images, 'png', side_effect=lambda fig: fig):
            fig = readme_images.timeline(['20251225', '20260301', '20261221'],
                                         [800, 900, 1300], [3200000, 3500000, 5100000])
        left, right = fig.axes
        np.testing.assert_allclose(left.get_yticks(), right.get_yticks())
        for lines in (left.get_xgridlines(), left.get_ygridlines()):
            self.assertGreater(sum(line.get_visible() for line in lines), 2)
        self.assertEqual(left.get_xticklabels()[-1].get_text(), '2026-12-21')
        labels = dict(zip([t.get_text() for t in left.get_yticklabels()],
                          [t.get_text() for t in right.get_yticklabels()]))
        self.assertEqual(labels['1,000'], '400.0万')
        fig.clear()


class ImportTests(unittest.TestCase):
    def setUp(self):
        dpi = patch.object(readme_images, 'MAP_DPI', 40)
        dpi.start()
        self.addCleanup(dpi.stop)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.data = self.root / 'web/data'
        self.data.mkdir(parents=True)
        (self.root / 'history').mkdir()
        (self.root / 'add_labels').mkdir()
        self.ds = dict(name='测试', paths=['甲', '乙', '丙'], levelPathFile='leaf.json',
                       levels=[dict(index=0, leaf=True, geo='geometry.gz')])
        (self.data / 'leaf.json').write_bytes(snapshots.encode({'0': {'paths': ['乙', '甲', '丙']}}))
        # Origin belongs to 乙. 甲 surrounds it but contains a hole. Leaf order
        # differs from the raw paths in the manifest, as on the real site.
        def ring(x):
            return [(-x, -x), (x, -x), (x, x), (-x, x)]
        raw, _ = bd.build_geometry([dict(rings=[ring(1000)]),
                                    dict(rings=[ring(4000), ring(2000)], parents=[-1, 0]),
                                    dict(rings=[ring(50000)])])
        (self.data / 'geometry.gz').write_bytes(gzip.compress(raw))
        day = '20261201'
        info = dict(date=day, count=1)
        manifest = dict(points=info, dates=[day], datasets=[self.ds])
        (self.data / 'manifest.json').write_bytes(snapshots.encode(manifest))
        (self.data / 'points_meta.json').write_bytes(snapshots.encode(info))
        (self.data / 'dates.json').write_bytes(snapshots.encode({
            day: dict(entries=[['丙', 1]], counts=[[0, 1]], levels={'world':[5]}, orphans=[])}))
        keys = tracks.read_fwss(fwss(32))
        points, mask = tracks.pack_tracks(keys, np.array([[0, 65535]], dtype='<u2'))
        (self.data / 'points.bin.gz').write_bytes(points)
        (self.data / 'points_first.bin.gz').write_bytes(mask)

    def test_preview_and_commit(self):
        preview = snapshots.Preview(fwss(), '20261202', self.root)
        images = self.root / 'docs/images'
        self.assertFalse(images.exists())
        self.assertEqual(len(list((self.root / 'history').iterdir())), 0)
        self.assertEqual(preview.counts, {'乙': 1})
        self.assertEqual(preview.initial, [4, 4, 1])
        rows = preview.summary['regions']
        self.assertEqual([(r['path'], r['group']) for r in rows],
                         [('乙', 'new'), ('丙', 'changed'), ('甲', 'unchanged')])
        self.assertEqual((rows[1]['label'], rows[1]['count'], rows[1]['removed']), (1, 0, 1))
        self.assertEqual(preview.summary['added'], 1)
        self.assertEqual(preview.summary['removed'], 1)
        with self.assertRaises(ValueError):
            preview.commit({'丙': 4})
        result = preview.commit({'乙': 2})
        self.assertEqual(result['level'], 8)
        chart = (images / 'timeline.png').read_bytes()
        self.assertEqual(struct.unpack_from('>II', chart, 16), (2048, 1152))
        self.assertTrue((images / 'overview.png').read_bytes().startswith(b'\x89PNG'))
        with self.assertRaises(ValueError):
            preview.commit({})
        with patch.object(bd, 'PROJECT', self.root):
            row = bd.build_dates([self.ds], self.ds['paths'])['20261202']
        self.assertEqual(row['countUnit'], 1)
        self.assertEqual(row['counts'], [[1, 1]])
        self.assertEqual(row['levels']['world'][0], 8)
        for name in snapshots.TRACK_FILES:
            self.assertEqual((self.data / name).read_bytes(), (self.root / '.timeline' / name).read_bytes())
        next_day = snapshots.Preview(fwss(32), '20261203', self.root)
        self.assertEqual(next_day.initial, [4, 2, 1])
        self.assertEqual(next_day.summary['added'], 1)
        self.assertEqual(next_day.summary['removed'], 1)

    def test_stale_preview(self):
        preview = snapshots.Preview(fwss(), '20261202', self.root)
        (self.root / 'total_level.json').write_text('[]')
        with self.assertRaisesRegex(ValueError, '重新预览'):
            preview.commit({})
        self.assertFalse(preview.history.exists())

    def test_render_failure_leaves_snapshot_untouched(self):
        preview = snapshots.Preview(fwss(), '20261202', self.root)
        with patch.object(readme_images, 'overview', side_effect=ValueError('render')):
            with self.assertRaisesRegex(ValueError, 'render'):
                preview.commit({})
        self.assertEqual(preview.before, snapshots.revision(self.root))
        self.assertFalse((self.root / 'docs/images/timeline.png').exists())

    def test_label_save_refreshes_images(self):
        day = '20261202'
        (self.root / 'history' / f'{snapshots.CSV}_20261201.csv').write_text(
            'name,count,label,unit\n甲,1,通過,1\n丙,0,宿泊,1\n', encoding='utf-8')
        (self.root / 'add_labels/add_label_list_fullname_20261201.json').write_bytes(
            snapshots.encode({'stayed': ['丙']}))
        snapshots.Preview(fwss(), day, self.root).commit({})
        images = self.root / 'docs/images'
        before = {p: p.read_bytes() for p in images.glob('*.png')}
        with patch.multiple(serve, PROJECT=self.root, DATA_DIR=self.data,
                            TOTAL_LEVEL=self.root/'total_level.json', LABEL_DIR=self.root/'add_labels'), \
                patch.object(bd, 'PROJECT', self.root):
            result = serve.Handler.handle_save(None, dict(currentDate=day,
                changes=[dict(path='乙', label=2)]))
        self.assertFalse(result['warning'])
        self.assertEqual(result['levels'][day], 8)
        self.assertEqual(len(before), 2)
        for path, old in before.items():
            self.assertNotEqual(path.read_bytes(), old)

    def test_equal_count_but_different_grid_cells(self):
        # Swap the only point for a different one in the same polygon.
        points, mask = tracks.pack_tracks(tracks.read_fwss(fwss(16)), np.array([[0, 65535]], dtype='<u2'))
        (self.data / 'points.bin.gz').write_bytes(points)
        (self.data / 'points_first.bin.gz').write_bytes(mask)
        preview = snapshots.Preview(fwss(8), '20261202', self.root)
        row = preview.summary['regions'][0]
        self.assertEqual((row['path'], row['group'], row['added'], row['removed'], row['count']),
                         ('甲', 'changed', 1, 1, 1))
        self.assertEqual(row['label'], row['before'])
        preview.commit({})
        again = snapshots.Preview(fwss(8), '20261203', self.root)
        self.assertTrue(all(r['group'] == 'unchanged' for r in again.summary['regions']))

    def test_hole(self):
        # x=2 -> 0.00017166°, inside 甲's hole but outside 乙.
        keys = tracks.read_fwss(fwss(32 + 16))
        spans = np.array([[0, 65535], [1, 65535]], dtype='<u2')
        counts, gains, losses = tracks.region_changes(self.data, [self.ds], keys, spans, 1)
        self.assertEqual(counts, {'丙': 1, '甲': 1})
        self.assertEqual(gains, {'甲': 1})
        self.assertEqual(losses, {})


if __name__ == '__main__':
    unittest.main()
