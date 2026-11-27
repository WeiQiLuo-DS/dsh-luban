"""Persistent Python frame server (stdlib only): 8-byte LE length frames in, JSON frames out."""
import base64, io, json, os, struct, sys, tempfile, traceback

INLINE_LIMIT = 16 * 1024
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_IMAGES = 2
IMAGES = []


class _Capture(io.TextIOBase):
    """In-memory text/bytes capture replacing sys.stdout and sys.stderr."""

    encoding = "utf-8"
    errors = "strict"

    def __init__(self):
        super().__init__()
        self.buf = io.BytesIO()
        self.buffer = self

    def write(self, data):
        if isinstance(data, str):
            self.buf.write(data.encode("utf-8", "replace"))
            return len(data)
        if isinstance(data, (bytes, bytearray, memoryview)):
            return self.buf.write(data)
        raise TypeError("write() argument must be str or bytes")

    def writable(self):
        return True


def show_image(path):
    """Attach a local PNG/JPEG/GIF/WebP image (max 5 MiB, max 2 per call)."""
    if len(IMAGES) >= MAX_IMAGES:
        raise ValueError("show_image accepts at most %d images per call" % MAX_IMAGES)
    with open(os.fspath(path), "rb") as handle:
        data = handle.read(MAX_IMAGE_BYTES + 1)
    if len(data) > MAX_IMAGE_BYTES:
        raise ValueError("image exceeds %d bytes" % MAX_IMAGE_BYTES)
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        mime = "image/png"
    elif data.startswith(b"\xff\xd8\xff"):
        mime = "image/jpeg"
    elif data[:6] in (b"GIF87a", b"GIF89a"):
        mime = "image/gif"
    elif data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        mime = "image/webp"
    else:
        raise ValueError("unsupported image format (expected PNG/JPEG/GIF/WebP)")
    IMAGES.append({"mimeType": mime, "base64": base64.b64encode(data).decode("ascii")})


def _write_all(stream, data):
    view = memoryview(data)
    while view:
        view = view[stream.write(view):]


def _read_exact(stream, size):
    parts = []
    while size:
        chunk = stream.read(size)
        if not chunk:
            return None
        parts.append(chunk)
        size -= len(chunk)
    return b"".join(parts)


def _send(stream, payload):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    _write_all(stream, struct.pack("<Q", len(data)) + data)


def _response(raw, ok, capture_dir):
    text, spilled = "", len(raw) > INLINE_LIMIT
    if not spilled:
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            spilled = True
    path = None
    if spilled:
        path = os.path.join(capture_dir, "capture-%s.log" % os.urandom(8).hex())
        with open(path, "wb") as handle:
            handle.write(raw)
        text = "output (%d bytes) spilled to %s" % (len(raw), path)
    return {"ok": ok, "spilled": spilled, "inlineText": text,
            "spilledPath": path, "bytes": len(raw), "images": list(IMAGES)}


def main():
    if os.name == "nt":
        import msvcrt

        for fd in (0, 1):
            try:
                msvcrt.setmode(fd, os.O_BINARY)
            except OSError:
                pass
    capture_dir = os.environ.get("WB_PY_CAPTURE_DIR") or os.path.join(tempfile.gettempdir(), "wb-python-captures")
    if "--capture-dir" in sys.argv:
        capture_dir = sys.argv[sys.argv.index("--capture-dir") + 1]
    os.makedirs(capture_dir, exist_ok=True)
    # Keep private duplicates of the real stdio handles, then point fds 0/1/2
    # at the null device so user code cannot corrupt the control framing.
    rx = os.fdopen(os.dup(0), "rb", 0)
    tx = os.fdopen(os.dup(1), "wb", 0)
    null = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(null, fd)
    os.close(null)
    sys.stdin = io.StringIO("")
    sys.stdout = sys.stderr = _Capture()
    g = {"__name__": "__main__", "show_image": show_image}
    while True:
        header = _read_exact(rx, 8)
        if header is None:
            break
        body = _read_exact(rx, struct.unpack("<Q", header)[0])
        if body is None:
            break
        capture = _Capture()
        sys.stdout = sys.stderr = capture
        IMAGES.clear()
        g["show_image"] = show_image
        ok = True
        try:
            exec(body.decode("utf-8", "replace"), g)
        except BaseException:
            ok = False
            traceback.print_exc(file=capture)
        _send(tx, _response(capture.buf.getvalue(), ok, capture_dir))


if __name__ == "__main__":
    main()
