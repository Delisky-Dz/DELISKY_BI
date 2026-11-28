"""Export only the public templates and their own static files."""
import os
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings.development")
for key, value in {"DJANGO_SECRET_KEY": "public-build", "DB_NAME": "delisky_bi_dev",
                   "DB_USER": "build", "DB_PASSWORD": "unused"}.items():
    os.environ.setdefault(key, value)

import django
django.setup()
from django.template.loader import render_to_string
from django.utils.translation import override
from apps.recruitment.forms import JobApplicationForm
from apps.website.views import HOME_CONTENT

out = ROOT / "public_site/dist"
shutil.copytree(ROOT / "apps/website/static/website", out / "static/website", dirs_exist_ok=True)
for lang in ("ar", "en"):
    with override(lang):
        pages = {
            "": ("website/home.html", {"content": HOME_CONTENT[lang]}),
            "careers/apply": ("recruitment/application_form.html", {
                "form": JobApplicationForm(language=lang), "turnstile_enabled": True,
                "turnstile_site_key": "SITE_KEY_PLACEHOLDER", "csrf_token": "NOTPROVIDED"}),
            "careers/success": ("recruitment/application_success.html", {}),
        }
        for route, (template, context) in pages.items():
            html = render_to_string(template, context).replace('https://app.delisky-dz.com"', 'https://app.delisky-dz.com/"')
            if route.endswith("apply"):
                html = html.replace("novalidate", "").replace("</form>", '<input type="hidden" name="submission_key" value="FORM_UUID"></form>')
            target = out / lang / route / "index.html"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(html, encoding="utf-8")
