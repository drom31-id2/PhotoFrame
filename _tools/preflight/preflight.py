#!/usr/bin/env python3
"""Read-only input audit; only normalized, decoded PNGs go into model-images."""
import argparse
import io
import json
import os
import stat
import sys
import tempfile
import warnings
import zipfile
from pathlib import Path, PurePosixPath

try:
    from PIL import Image, ImageFile, ImageOps
except ImportError:
    sys.exit('Pillow is required. Install in your local Python environment: python -m pip install Pillow')

MAX_FILE = 64 * 1024**2
MAX_TOTAL = 512 * 1024**2
MAX_ITEMS = 10000
MAX_DEPTH = 2
MAX_PIXELS = 40_000_000
MAX_OUTPUT = 8 * 1024**2
MAX_EXPORT_TOTAL = 256 * 1024**2
FORMATS = ['JPEG', 'PNG', 'WEBP', 'GIF', 'BMP', 'TIFF']
EXTS = {'.jpg', '.jpeg', '.jpe', '.jfif', '.png', '.webp', '.gif', '.bmp', '.tif', '.tiff'}
UNSUPPORTED = {'.heic', '.heif', '.avif', '.svg', '.ico', '.raw', '.dng', '.cr2', '.nef', '.arw', '.psd', '.exr', '.hdr', '.tga', '.dds', '.jxl'}
SKIP_DIRS = {'.git', '.cargo-home', '.cargo-cache', 'target', 'node_modules', '__pycache__', '.venv', '_preflight'}
Image.MAX_IMAGE_PIXELS = MAX_PIXELS
ImageFile.LOAD_TRUNCATED_IMAGES = False


def signature(data):
    return (data.startswith((b'\xff\xd8', b'\x89PNG\r\n\x1a\n', b'GIF87a', b'GIF89a', b'BM', b'II*\x00', b'MM\x00*'))
            or (data.startswith(b'RIFF') and data[8:12] == b'WEBP'))


def normalized_name(name):
    n = name.replace('\\', '/')
    p = PurePosixPath(n)
    if p.is_absolute() or '..' in p.parts or ':' in n or '\x00' in n or not p.parts:
        raise ValueError('unsafe archive member path')
    return str(p)


def is_link(p):
    attrs = getattr(p.lstat(), "st_file_attributes", 0)
    return p.is_symlink() or bool(attrs & 0x400)


class Audit:
    def __init__(self, out):
        self.out = out
        self.rows = []
        self.total = 0
        self.export_total = 0
        self.items = 0
        self.halted = False
        (out / 'model-images').mkdir()

    def row(self, name, status, detail='', **extra):
        self.rows.append(dict(path=name, status=status, detail=detail, **extra))

    def budget(self, name, size):
        if self.halted:
            return False
        self.items += 1
        if self.items > MAX_ITEMS or self.total + size > MAX_TOTAL:
            self.row(name, 'blocked', 'scan budget exceeded; remaining inputs not checked')
            self.halted = True
            return False
        if size > MAX_FILE:
            self.row(name, 'blocked', 'file exceeds 64 MiB limit')
            return False
        self.total += size
        return True

    def image(self, name, data):
        path = None
        try:
            with warnings.catch_warnings():
                warnings.simplefilter('error', Image.DecompressionBombWarning)
                # verify() is not sufficient; reopen and decode pixels strictly.
                with Image.open(io.BytesIO(data), formats=FORMATS) as im:
                    im.verify()
                with Image.open(io.BytesIO(data), formats=FORMATS) as im:
                    if getattr(im, 'n_frames', 1) != 1:
                        raise ValueError('multi-frame image not eligible for model export')
                    im.load()
                    original = im.size
                    fmt = im.format
                    pic = ImageOps.exif_transpose(im).convert('RGB')
                    pic.thumbnail((2048, 2048))
                    # New object avoids carrying original EXIF/text/ICC metadata.
                    clean = Image.new('RGB', pic.size)
                    clean.paste(pic)
                    buf = io.BytesIO()
                    clean.save(buf, format='PNG')
                    if buf.tell() > MAX_OUTPUT:
                        clean.thumbnail((1280, 1280))
                        buf = io.BytesIO()
                        clean.save(buf, format='PNG')
                    if buf.tell() > MAX_OUTPUT:
                        raise ValueError('normalized PNG exceeds output limit')
                    with Image.open(io.BytesIO(buf.getvalue()), formats=['PNG']) as check:
                        check.load()
                    if self.export_total + buf.tell() > MAX_EXPORT_TOTAL:
                        raise ValueError("total PNG export budget exceeded")
                    relative = f'model-images/{len(self.rows)+1:05d}.png'
                    path = self.out / relative
                    path.write_bytes(buf.getvalue())
                    self.export_total += buf.tell()
                    self.row(name, 'image_ok', f'{fmt} {original[0]}x{original[1]}', model_copy=relative, output_size=list(clean.size))
        except Exception as e:
            if path is not None and path.exists():
                path.unlink()
            self.row(name, 'blocked', f'image decode/export: {type(e).__name__}: {e}')

    def data(self, name, data, depth):
        ext = PurePosixPath(name.replace('\\', '/')).suffix.lower()
        if ext == '.zip' or data.startswith((b'PK\x03\x04', b'PK\x05\x06')):
            self.archive(name, io.BytesIO(data), depth+1)
        elif ext in EXTS or signature(data):
            self.image(name, data)
        elif ext in UNSUPPORTED:
            self.row(name, 'blocked', 'unsupported image type; not exported')
        elif ext == '.json':
            try:
                json.loads(data.decode('utf-8-sig'))
                self.row(name, 'json_ok', 'syntax only; not exported')
            except (ValueError, UnicodeError) as e:
                self.row(name, 'blocked', f'JSON syntax/encoding: {e}')
        else:
            self.row(name, 'not_validated', 'readable bytes only; not exported')

    def archive(self, name, source, depth):
        if depth > MAX_DEPTH:
            self.row(name, 'blocked', 'nested ZIP depth limit; not inspected')
            return
        try:
            with zipfile.ZipFile(source) as z:
                seen = set()
                for entry in z.infolist():
                    if self.halted:
                        break
                    raw = entry.filename
                    label = name + '::' + raw
                    try:
                        normalized = normalized_name(raw)
                        if entry.is_dir() or raw.endswith('\\'):
                            continue
                        key = normalized.casefold()
                        if key in seen:
                            raise ValueError('duplicate archive member path')
                        seen.add(key)
                        if stat.S_ISLNK(entry.external_attr >> 16):
                            raise ValueError('archive symlink not inspected')
                        if not self.budget(label, entry.file_size):
                            continue
                        # No extraction; read validates ZIP member CRC.
                        self.data(label, z.read(entry), depth)
                    except Exception as e:
                        self.row(label, 'blocked', f'ZIP member: {type(e).__name__}: {e}')
                self.row(name, 'archive_scanned' if not self.halted else 'blocked', 'members checked individually; inspect member statuses')
        except Exception as e:
            self.row(name, 'blocked', f'ZIP open: {type(e).__name__}: {e}')

    def file(self, p, label):
        try:
            if is_link(p):
                self.row(label, 'blocked', 'link/junction not followed')
                return
            if not self.budget(label, p.stat().st_size):
                return
            with p.open('rb') as f:
                data = f.read(MAX_FILE+1)
            if len(data) > MAX_FILE:
                self.row(label, 'blocked', 'file changed/exceeds limit')
                return
            self.data(label, data, 0)
        except Exception as e:
            self.row(label, 'blocked', f'file read: {type(e).__name__}: {e}')

    def scan(self, source):
        if source.is_file():
            self.file(source, source.name)
            return
        def walk_error(e):
            self.row(str(e.filename), 'blocked', f'directory read: {e}')
        for root, dirs, files in os.walk(source, followlinks=False, onerror=walk_error):
            if self.halted:
                break
            for d in list(dirs):
                p = Path(root) / d
                try:
                    if d.lower() in SKIP_DIRS or p.absolute() in (self.out, self.out.parent) or is_link(p):
                        dirs.remove(d)
                        self.row(str(p.relative_to(source)), 'skipped', 'cache/output/link directory')
                except OSError as e:
                    dirs.remove(d)
                    self.row(str(p.relative_to(source)), 'blocked', f'directory access: {e}')
            for f in sorted(files):
                if self.halted:
                    break
                p = Path(root) / f
                self.file(p, str(p.relative_to(source)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('input', type=Path, help='directory, ZIP, or individual file')
    parser.add_argument('--out', type=Path, required=True, help='output parent; a fresh run directory is created')
    args = parser.parse_args()
    source = args.input.resolve(strict=True)
    parent = args.out.resolve()
    if parent == source:
        parser.error('output parent must not be the input directory itself')
    parent.mkdir(parents=True, exist_ok=True)
    out = Path(tempfile.mkdtemp(prefix='run-', dir=parent))
    audit = Audit(out)
    audit.scan(source)
    from collections import Counter
    counts = dict(Counter(r['status'] for r in audit.rows))
    report = dict(input=str(source), counts=counts, scan_budget_exhausted=audit.halted, entries=audit.rows)
    (out / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print('Report:', out / 'report.json')
    print('Model images:', out / 'model-images')
    print(json.dumps(counts))
    return 2 if counts.get('blocked') else 0


if __name__ == '__main__':
    sys.exit(main())
