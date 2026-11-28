import hashlib
import json
import tempfile
import uuid
from unittest.mock import Mock, patch
from django.core.management import call_command, CommandError
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.db import DatabaseError, connection
from django.urls import reverse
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

    def test_partial_file_left_by_interrupted_write_can_recover(self):
        from pathlib import Path
        blob = b"%PDF-complete"
        self.row["cv_sha256"] = hashlib.sha256(blob).hexdigest()
        self.transport.request.return_value = blob
        with tempfile.TemporaryDirectory() as folder, override_settings(MEDIA_ROOT=folder):
            partial = Path(folder, "recruitment/cv/2026/01", self.row["cloud_submission_id"] + ".pdf")
            partial.parent.mkdir(parents=True)
            partial.write_bytes(b"%PD")
            self.assertTrue(import_row(self.transport, self.row))
            with JobApplication.objects.get().cv.open() as pdf:
                self.assertEqual(pdf.read(), blob)

    def test_cv_download_failure(self):
        self.row["cv_sha256"]="missing"
        self.transport.request.side_effect=OSError()
        with self.assertRaises(OSError):
            import_row(self.transport,self.row)
        self.assertFalse(JobApplication.objects.exists())

    def test_rollback_after_insert_and_storage_failure(self):
        with patch("django.db.models.query.QuerySet.update", side_effect=DatabaseError()):
            with self.assertRaises(DatabaseError):
                import_row(self.transport, self.row)
        self.assertFalse(JobApplication.objects.exists())
        self.transport.request.return_value = b"%PDF-test"
        self.row["cv_sha256"] = hashlib.sha256(b"%PDF-test").hexdigest()
        with tempfile.TemporaryDirectory() as folder, override_settings(MEDIA_ROOT=folder):
            with patch("django.core.files.storage.FileSystemStorage.save", side_effect=OSError()):
                with self.assertRaises(OSError):
                    import_row(self.transport, self.row)
            self.assertFalse(JobApplication.objects.exists())

    def test_import_visible_in_existing_accountant_views(self):
        import_row(self.transport, self.row)
        obj = JobApplication.objects.get()
        user = get_user_model().objects.create_user(username="cloud-accountant")
        user.groups.add(Group.objects.get_or_create(name="Accountant")[0])
        self.client.force_login(user)
        for view, args in [("list", []), ("detail", [obj.pk])]:
            response = self.client.get(reverse("recruitment_accountant:" + view, args=args))
            self.assertContains(response, "Candidate")

    def test_busy_command_never_fetches(self):
        from io import StringIO
        from apps.recruitment.management.commands import sync_cloud_recruitment as command
        fake = Mock(vendor="postgresql", settings_dict={"NAME": "delisky_bi"})
        from unittest.mock import MagicMock
        fake.cursor.return_value = MagicMock()
        fake.cursor.return_value.__enter__.return_value.fetchone.return_value = ("delisky_bi", False)
        out = StringIO()
        with override_settings(SETTINGS_MODULE="config.settings.production"), patch.object(
            command, "connection", fake
        ), patch.object(command, "Client"), patch.object(command, "sync_batch") as fetch:
            call_command("sync_cloud_recruitment", stdout=out)
        self.assertIn("RESULT=BUSY", out.getvalue())
        fetch.assert_not_called()

    def test_postgres_lock_excludes_a_second_connection(self):
        other = connection.copy()
        try:
            with connection.cursor() as one, other.cursor() as two:
                one.execute("SELECT pg_advisory_lock(731124896)")
                try:
                    two.execute("SELECT pg_try_advisory_lock(731124896)")
                    self.assertFalse(two.fetchone()[0])
                finally:
                    one.execute("SELECT pg_advisory_unlock(731124896)")
        finally:
            other.close()

    def test_configuration_guards(self):
        with self.assertRaises(CommandError):
            call_command("sync_cloud_recruitment")
        for endpoint in ("http://test","https://u:p@test","https://test/extra"):
            with self.assertRaises(ValueError):
                Client(endpoint,"x"*32)
        with self.assertRaises(ValueError):
            Client("https://test","short")
