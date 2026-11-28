"""Private outbound recruitment transport and transaction boundary."""
import hashlib
import hmac
import http.client
import json
import time
import uuid
from urllib.parse import urlsplit

from django.core.files.uploadedfile import SimpleUploadedFile
from django.db import transaction
from django.utils.dateparse import parse_datetime
from django.utils.timezone import is_aware

from .forms import JobApplicationForm, MAX_CV_SIZE_BYTES
from .models import JobApplication


class TransportError(Exception):
    pass


class Client:
    def __init__(self, endpoint, secret, timeout=15):
        url = urlsplit(endpoint)
        if (url.scheme != "https" or not url.hostname or url.username or url.password
                or url.path not in ("", "/") or url.query or url.fragment or len(secret) < 32):
            raise ValueError("Invalid sync configuration")
        self.host = url.netloc.lower()
        self.secret = secret.encode()
        self.timeout = timeout

    def request(self, method, path, limit):
        for attempt in range(2):
            stamp, nonce = str(int(time.time())), str(uuid.uuid4())
            signed = "\n".join((method, self.host, path, stamp, nonce)).encode()
            headers = {"X-Time": stamp, "X-Nonce": nonce, "X-Signature":
                       hmac.new(self.secret, signed, hashlib.sha256).hexdigest()}
            conn = http.client.HTTPSConnection(self.host, timeout=self.timeout)
            try:
                conn.request(method, path, headers=headers)
                res = conn.getresponse()
                if res.status in (200, 204):
                    data = res.read(limit + 1)
                    if len(data) > limit:
                        raise TransportError("Oversized response")
                    return data
                if res.status < 500:
                    raise TransportError("Request rejected")
            except (OSError, http.client.HTTPException):
                pass
            finally:
                conn.close()
            if not attempt:
                time.sleep(0.25)
        raise TransportError("Cloud unavailable")


def import_row(client, row):
    ident = uuid.UUID(row["cloud_submission_id"])
    if JobApplication.objects.filter(cloud_submission_id=ident).exists():
        return False
    stamp = parse_datetime(row["submitted_at"])
    if not stamp or not is_aware(stamp):
        raise ValueError("Invalid timestamp")
    files = {}
    if row["cv_sha256"] is not None:
        blob = client.request("GET", f"/sync/{ident}/cv", MAX_CV_SIZE_BYTES)
        if hashlib.sha256(blob).hexdigest() != row["cv_sha256"]:
            raise ValueError("Invalid CV digest")
        files["cv"] = SimpleUploadedFile(f"{ident}.pdf", blob, content_type="application/pdf")
    form = JobApplicationForm(row["payload"], files)
    if not form.is_valid():
        raise ValueError("Invalid application")
    obj = form.save(commit=False)
    obj.cloud_submission_id = ident
    # Reuse a complete attachment left by a crash before the database commit.
    if files:
        storage = obj.cv.storage
        name = f"recruitment/cv/{stamp:%Y/%m}/{ident}.pdf"
        reuse = False
        if storage.exists(name):
            with storage.open(name, "rb") as previous:
                reuse = hashlib.file_digest(previous, "sha256").hexdigest() == row["cv_sha256"]
        if not reuse:
            # FileSystemStorage chooses a fresh name if a torn write survives.
            name = storage.save(name, files["cv"])
        obj.cv = name
    with transaction.atomic(durable=True):
        obj.save()
        JobApplication.objects.filter(pk=obj.pk).update(submitted_at=stamp)
    return True


def sync_batch(client, limit, counts):
    rows = json.loads(client.request("GET", f"/sync/pending?limit={limit}", 32*1024*1024))
    if not isinstance(rows, list) or len(rows) > limit:
        raise ValueError("Invalid batch")
    counts["FETCHED"] = len(rows)
    for row in rows:
        try:
            imported = import_row(client, row)
            counts["IMPORTED" if imported else "ALREADY_PRESENT"] += 1
            ident = uuid.UUID(row["cloud_submission_id"])
            client.request("POST", f"/sync/{ident}/ack", 0)
            counts["ACKED"] += 1
        except Exception:
            # Only counters escape this boundary. Field errors can contain applicant data.
            counts["FAILED"] += 1
