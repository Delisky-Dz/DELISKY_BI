from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("recruitment", "0001_initial")]
    operations = [migrations.AddField(
        model_name="jobapplication", name="cloud_submission_id",
        field=models.UUIDField(null=True, blank=True, unique=True, editable=False),
    )]
