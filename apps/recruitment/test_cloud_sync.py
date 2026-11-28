import hashlib
import json
import tempfile
import uuid
from unittest.mock import Mock, patch
from django.core.management import call_command, CommandError
from django.db import DatabaseError
from django.test import TransactionTestCase, override_settings

from .cloud_sync import Client, sync_batch, import_row
from .models import JobApplication


def sample():
    return {"cloud_submission_id":str(uuid.uuid4()), "submitted_at":"2026-01-01T12:00:00Z",
            "cv_sha256":None, "payload":{"first_name":"Test","last_name":"Candidate",
            "birth_date":"2000-01-01","marital_status":"SINGLE","children_count":0,
            "phone":"0555555555","wilaya":"Test","residence":"Test","requested_position":"SELLER",
            "experience_years":0}}


class CloudSyncTests(TransactionTestCase):
    def setUp(self):
        self.counts = dict.fromkeys(("FETCHED","FAILED","ACKED","IMPORTED","ALREADY_PRESENT"), 0)
        self.transport = Mock()
        self.row = sample()

    def test_ack_loss_replay_with_cv(self):
        blob = b"%PDF-test"
        self.row["cv_sha256"] = hashlib.sha256(blob).hexdigest()
        rows = json.dumps([self.row]).encode()
        self.transport.request.side_effect = [rows,blob,OSError(),rows,b""]
        with tempfile.TemporaryDirectory() as folder, override_settings(MEDIA_ROOT=folder):
            sync_batch(self.transport,20,self.counts)
            sync_batch(self.transport,20,self.counts)
            obj = JobApplication.objects.get()
            with obj.cv.open() as f:
                self.assertEqual(f.read(),blob)
            self.assertEqual(obj.submitted_at.year,2026)
            self.assertEqual((self.counts["FAILED"],self.counts["ALREADY_PRESENT"],self.counts["ACKED"]),(1,1,1))

    def test_bad_digest_does_not_block_next(self):
        self.row["cv_sha256"]="invalid"
        self.transport.request.side_effect=[json.dumps([self.row,sample()]),b"bad",b""]
        sync_batch(self.transport,20,self.counts)
        self.assertEqual((self.counts["FAILED"],self.counts["IMPORTED"],self.counts["ACKED"]),(1,1,1))

    def test_empty_and_infrastructure_failure(self):
        self.transport.request.side_effect=[b"[]",OSError()]
        sync_batch(self.transport,20,self.counts)
        with self.assertRaises(OSError):
            sync_batch(self.transport,20,self.counts)
        self.assertEqual(self.counts["FETCHED"],0)

    def test_database_failure_no_ack(self):
        self.transport.request.return_value=json.dumps([self.row])
        with patch.object(JobApplication,"save",side_effect=DatabaseError()):
            sync_batch(self.transport,20,self.counts)
        self.assertEqual(self.counts["ACKED"],0)
        self.assertFalse(JobApplication.objects.exists())

    def test_cv_download_failure(self):
        self.row["cv_sha256"]="missing"
        self.transport.request.side_effect=OSError()
        with self.assertRaises(OSError):
            import_row(self.transport,self.row)
        self.assertFalse(JobApplication.objects.exists())

    def test_configuration_guards(self):
        with self.assertRaises(CommandError):
            call_command("sync_cloud_recruitment")
        for endpoint in ("http://test","https://u:p@test","https://test/extra"):
            with self.assertRaises(ValueError):
                Client(endpoint,"x"*32)
        with self.assertRaises(ValueError):
            Client("https://test","short")
