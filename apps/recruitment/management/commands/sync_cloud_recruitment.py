import os

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from django.db import connection

from apps.recruitment.cloud_sync import Client, sync_batch


class Command(BaseCommand):
    help = "Pull one bounded batch from the private cloud recruitment API."

    def add_arguments(self, parser):
        parser.add_argument("--batch-size", type=int, default=20)
        parser.add_argument("--timeout", type=int, default=15)

    def handle(self, *args, **opts):
        if (settings.SETTINGS_MODULE != "config.settings.production" or connection.vendor != "postgresql"
                or connection.settings_dict["NAME"] != "delisky_bi"):
            raise CommandError("Production settings and delisky_bi are required")
        if not 1 <= opts["batch_size"] <= 100 or not 1 <= opts["timeout"] <= 60:
            raise CommandError("Invalid batch size or timeout")
        counts = dict.fromkeys(("FETCHED","IMPORTED","ALREADY_PRESENT","FAILED","ACKED"), 0)
        try:
            client = Client(os.environ.get("RECRUITMENT_SYNC_URL", ""),
                            os.environ.get("RECRUITMENT_SYNC_SECRET", ""), opts["timeout"])
            with connection.cursor() as cursor:
                cursor.execute("SELECT current_database(), pg_try_advisory_lock(731124896)")
                database, acquired = cursor.fetchone()
                if database != "delisky_bi":
                    raise ValueError("Unexpected database")
                if not acquired:
                    self.stdout.write("RESULT=BUSY")
                    return
                try:
                    sync_batch(client, opts["batch_size"], counts)
                finally:
                    cursor.execute("SELECT pg_advisory_unlock(731124896)")
        except Exception:
            counts["FAILED"] += 1
        for key, value in counts.items():
            self.stdout.write(f"{key}={value}")
        if counts["FAILED"]:
            raise CommandError("RESULT=FAIL")
        self.stdout.write("RESULT=PASS")
