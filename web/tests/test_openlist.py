"""OpenList tests use fake metadata only; no network or production files."""
import io
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import openlist_cloud as cloud
import serve


def folder(name):
    return dict(name=name, is_dir=True)


def file(name):
    return dict(name=name, is_dir=False, size=5)


def handler(body, kind='snapshot'):
    data = json.dumps(body).encode()
    return SimpleNamespace(
        client_address=('127.0.0.1', 1234), server=SimpleNamespace(server_port=8766),
        headers={'Host': '127.0.0.1:8766', 'Origin': 'http://127.0.0.1:8766',
                 'X-Keikenchi': kind, 'Content-Length': str(len(data))},
        rfile=io.BytesIO(data))


class OpenListTests(unittest.TestCase):
    def test_local_only(self):
        req = handler({})
        serve.local_openlist_request(req)
        for key, value in [('Host', 'public.example'), ('Origin', 'https://public.example'),
                           ('X-Forwarded-For', '192.0.2.1')]:
            req = handler({})
            req.headers[key] = value
            with self.assertRaises(ValueError):
                serve.local_openlist_request(req)
        req = handler({})
        req.client_address = ('192.0.2.1', 1234)
        with self.assertRaises(ValueError):
            serve.local_openlist_request(req)

    def test_studio_browses_other_databases(self):
        rows = [folder('Japan.fwdb'), folder('青岛.fwdb'), file('a.KML'), file('b.fwss'),
                file('c.kwmap'), file('sync.zip'), file('cache.json'), folder('..')]
        with patch.object(cloud, 'api', return_value=dict(content=rows)) as api:
            self.assertEqual([r['name'] for r in cloud.browse([])],
                             ['Japan.fwdb', '青岛.fwdb', 'a.KML', 'b.fwss', 'c.kwmap'])
            cloud.browse(['Japan.fwdb', 'Snapshots', '2026', '07 JUL'])
            api.assert_called_with('list', '/Japan.fwdb/Snapshots/2026/07 JUL')
        for invalid in [['..'], ['a/b'], ['a\\b'], ['%2E%2E'], [''], '/']:
            with self.assertRaises(ValueError):
                cloud.browse(invalid)
        with self.assertRaises(ValueError):
            cloud.studio_file(['sync.zip'], 5)

    def test_download_only_through_local_proxy(self):
        path = '/青岛.fwdb/a.fwss'
        for url in ['https://example.org/p' + path, cloud.BASE + '/p/other.fwss']:
            with patch.object(cloud, 'api', return_value=dict(size=5, raw_url=url)):
                with self.assertRaises(ValueError):
                    cloud.file_url(path, 5)

    def test_timestamp_order_and_preview(self):
        newest = '合并-20261225T230000+0800.fwss'
        def fake(method, path):
            if method == 'get':
                return dict(size=5, raw_url=cloud.BASE + '/p/坚果云' + path)
            return dict(content={
                cloud.ROOT: [folder('2026'), folder('2025')],
                cloud.ROOT + '/2026': [folder('9 SEP'), folder('12 DEC')],
                cloud.ROOT + '/2026/12 DEC': [
                    file('VicSS-20261226T010000+1200.fwss'), file(newest),
                    file('unknown.fwss'), file('a.zip')],
            }[path])

        with patch.object(cloud, 'api', side_effect=fake):
            result = serve.snapshot_request(handler({}), urlparse(serve.OPENLIST_LIST))
            self.assertEqual(result['month'], '12 DEC')
            self.assertEqual(result['skipped'], 1)
            self.assertEqual(result['files'][0]['name'], newest)
            item = dict(year='2026', month='12 DEC', name=newest, size=5)
            with patch.object(cloud, 'fetch', return_value=b'12345'), \
                    patch('snapshots.Preview') as preview, patch.object(serve, 'PREVIEW'), \
                    patch.object(serve, 'PREVIEW_UNTIL'):
                serve.snapshot_request(handler(item), urlparse(serve.OPENLIST_PREVIEW))
                preview.assert_called_once_with(b'12345', '20261225')
                preview.return_value.commit.assert_not_called()
            with self.assertRaises(ValueError):
                cloud.download(dict(item, name='../other.fwss'))
            with self.assertRaises(ValueError):
                cloud.download(dict(item, size=3))
            with patch.object(cloud, 'fetch', return_value=b'abc'), self.assertRaises(ValueError):
                cloud.download(item)


if __name__ == '__main__':
    unittest.main()
