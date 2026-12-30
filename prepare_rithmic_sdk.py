"""Compile only the supported ticker-plant messages from the local licensed SDK."""
import hashlib
import io
from pathlib import Path
import sys
import tempfile
import zipfile

from grpc_tools import protoc
from wire import NAMES, SDK_FILE, official_schemas

ARCHIVE_SHA256 = "444b86804d55eea6e2ae53ef6053647886c31424c585ad699cc21d3373b83622"


def prepare(path):
    raw = Path(path).read_bytes()
    if hashlib.sha256(raw).hexdigest() != ARCHIVE_SHA256:
        raise ValueError("Expected the verified RProtocolAPI 0.91.0.0 archive")
    with zipfile.ZipFile(io.BytesIO(raw)) as sdk, tempfile.TemporaryDirectory(dir=SDK_FILE.parent) as tmp:
        folder = Path(tmp)
        inputs = []
        for kind, name in NAMES.items():
            directory = "proto" if kind else "samples/samples.py"
            source = sdk.read(f"0.91.0.0/{directory}/{name}.proto")
            source_path = folder / (name + ".proto")
            source_path.write_bytes(source)
            inputs.append(str(source_path))
        target = folder / "messages.pb"
        if protoc.main(["protoc", "-I"+tmp, "--descriptor_set_out="+str(target), *inputs]):
            raise RuntimeError("SDK schema compilation failed")
        messages = official_schemas(target.read_bytes())
        target.chmod(0o600)
        target.replace(SDK_FILE)
        print(f"RProtocolAPI 0.91.0.0 ready: {len(messages)} message types")


if __name__ == "__main__":
    prepare(sys.argv[1])
