import io
import tempfile
import unittest
import zipfile
from pathlib import Path
from PIL import Image
from preflight import Audit, MAX_FILE


def png():
    b = io.BytesIO()
    Image.new('RGB', (16, 10), 'blue').save(b, 'PNG')
    return b.getvalue()


class Tests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.out = self.root / 'output'
        self.out.mkdir()
        self.a = Audit(self.out)

    def tearDown(self):
        self.tmp.cleanup()

    def test_valid_png(self):
        self.a.data('valid.png', png(), 0)
        self.assertEqual(self.a.rows[-1]['status'], 'image_ok')
        with Image.open(self.out / self.a.rows[-1]['model_copy']) as im:
            im.load()
            self.assertEqual(im.size, (16, 10))

    def test_corrupt_image(self):
        self.a.data('broken.jpg', b'\xff\xd8\xff\xd9', 0)
        self.assertEqual(self.a.rows[-1]['status'], 'blocked')
        self.assertEqual(list((self.out/'model-images').iterdir()), [])

    def test_mislabeled_png(self):
        self.a.data('image.dat', png(), 0)
        self.assertEqual(self.a.rows[-1]['status'], 'image_ok')

    def test_bad_json(self):
        self.a.data('bad.json', b'{', 0)
        self.assertEqual(self.a.rows[-1]['status'], 'blocked')

    def test_zip_traversal(self):
        b = io.BytesIO()
        with zipfile.ZipFile(b, 'w') as z:
            z.writestr('../bad.png', png())
        self.a.archive('bad.zip', b, 1)
        self.assertEqual(self.a.rows[0]['status'], 'blocked')
        self.assertEqual(list((self.out/'model-images').iterdir()), [])

    def test_nested_zip(self):
        b = io.BytesIO()
        with zipfile.ZipFile(b, 'w') as z:
            z.writestr('pic.png', png())
        self.a.data('inner.zip', b.getvalue(), 0)
        self.assertEqual(self.a.rows[0]['status'], 'image_ok')

    def test_large_file(self):
        self.assertFalse(self.a.budget('large.png', MAX_FILE+1))
        self.assertEqual(self.a.rows[-1]['status'], 'blocked')

    def test_unknown_is_not_validated(self):
        self.a.data('app.exe', b'MZfake', 0)
        self.assertEqual(self.a.rows[-1]['status'], 'not_validated')

    def test_directory_skip_cache_and_output(self):
        (self.root/'.cargo-home').mkdir()
        (self.root/'.cargo-home'/'bad.jpg').write_bytes(b'bad')
        (self.root/'good.png').write_bytes(png())
        self.a.scan(self.root)
        self.assertEqual(sum(r['status']=='image_ok' for r in self.a.rows), 1)
        self.assertTrue(any(r['status']=='skipped' for r in self.a.rows))

if __name__ == '__main__':
    unittest.main()
