import hashlib
import io
import shutil
import sys
import urllib.request
import zipfile
from pathlib import Path

CADUCUS_WHEEL_URL = (
    "https://files.pythonhosted.org/packages/0a/2c/"
    "ecdbcea1f8e37c124b3dd0b991c80d09aa5d5d23b7275fcd5882fe47874c/caducus-0.7.0-py3-none-any.whl"
)
CADUCUS_WHEEL_SHA256 = "f10cff9c8ada7271dae828734a4d8102542a1146e9d9e61cbf3f01b40df12bbd"
LAMBDA_SOURCE_DIRECTORY = Path(__file__).resolve().parent


def download_wheel(url):
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read()


def build_lambda_package(output_directory, wheel_bytes, expected_sha256=CADUCUS_WHEEL_SHA256):
    actual_sha256 = hashlib.sha256(wheel_bytes).hexdigest()
    if actual_sha256 != expected_sha256:
        raise RuntimeError("Caducus wheel hash mismatch: %s" % actual_sha256)
    output_directory = Path(output_directory)
    if output_directory.exists():
        shutil.rmtree(output_directory)
    output_directory.mkdir(parents=True)
    with zipfile.ZipFile(io.BytesIO(wheel_bytes)) as wheel:
        wheel.extractall(output_directory)
    shutil.copy(LAMBDA_SOURCE_DIRECTORY / "lead_alert_handler.py", output_directory)
    shutil.copytree(LAMBDA_SOURCE_DIRECTORY / "config", output_directory / "config")


if __name__ == "__main__":
    build_lambda_package(sys.argv[1], download_wheel(CADUCUS_WHEEL_URL))
