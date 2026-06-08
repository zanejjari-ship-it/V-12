#!/usr/bin/env python3
"""
Refresh WYMD dashboard data from the public openFDA drug adverse-event API.

The script fetches the latest available FAERS/openFDA adverse-event snapshot,
cleans the nested event records, aggregates them into dashboard-ready tables,
and upserts the results to Supabase.

Required environment variables:
  SUPABASE_URL=https://your-project.supabase.co
  SUPABASE_SERVICE_ROLE_KEY=your_service_role_or_secret_key

Optional environment variables:
  OPENFDA_API_KEY=your_openfda_key
  OPENFDA_START_DATE=YYYYMMDD  (optional manual override)
  OPENFDA_END_DATE=YYYYMMDD    (optional manual override)
  OPENFDA_MAX_RECORDS=2000

By default, the script finds the latest receivedate available in openFDA and refreshes
an automatic rolling 12-month window ending with that latest complete month, e.g.
Apr 2025 to Mar 2026.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from typing import Any, Dict, Iterable, List, Tuple

OPENFDA_ENDPOINT = "https://api.fda.gov/drug/event.json"

COUNTRIES = {
    "US": ("United States", 38, -97), "CA": ("Canada", 56, -106), "GB": ("United Kingdom", 54, -2),
    "UK": ("United Kingdom", 54, -2), "FR": ("France", 46, 2), "DE": ("Germany", 51, 10),
    "IT": ("Italy", 42, 12), "ES": ("Spain", 40, -4), "BR": ("Brazil", -10, -55),
    "AR": ("Argentina", -34, -64), "MX": ("Mexico", 23, -102), "ZA": ("South Africa", -30, 24),
    "IN": ("India", 22, 79), "JP": ("Japan", 36, 138), "CN": ("China", 35, 103),
    "AU": ("Australia", -25, 133), "KR": ("South Korea", 36, 128), "NL": ("Netherlands", 52, 5),
    "SE": ("Sweden", 62, 15), "BE": ("Belgium", 50, 4), "CH": ("Switzerland", 47, 8),
    "NO": ("Norway", 61, 8), "DK": ("Denmark", 56, 10), "FI": ("Finland", 64, 26),
    "IE": ("Ireland", 53, -8), "PT": ("Portugal", 39, -8), "PL": ("Poland", 52, 19),
    "TR": ("Turkey", 39, 35), "RU": ("Russia", 61, 105), "NZ": ("New Zealand", -41, 174),
}

BODY_SYSTEM_RULES = [
    ("Gastrointestinal", ["NAUSEA", "VOMIT", "DIARR", "ABDOM", "CONSTIP", "GASTR", "DYSPEP", "STOMACH"]),
    ("Nervous system", ["HEADACHE", "DIZZ", "SEIZ", "TREMOR", "SOMNOL", "SYNCOPE", "MIGRAINE", "NEURO"]),
    ("Skin", ["RASH", "PRUR", "URTIC", "ERYTHEMA", "DERMAT", "SKIN", "SWELLING", "ANGIO"]),
    ("Respiratory", ["DYSPNO", "COUGH", "RESPIR", "ASTHMA", "BRONCH", "PNEUMON", "WHEEZ"]),
    ("General", ["FATIGUE", "PAIN", "PYREXIA", "MALAISE", "OEDEMA", "DRUG INEFFECTIVE"]),
    ("Cardiac", ["CARDI", "CHEST", "PALPIT", "TACHY", "ARRHY", "MYOCARD", "HEART"]),
    ("Psychiatric", ["ANXI", "DEPRESS", "INSOM", "CONFUS", "SUICID", "AGIT", "HALLUC"]),
    ("Musculoskeletal", ["MYALG", "ARTH", "MUSCLE", "BACK", "JOINT", "BONE"]),
    ("Vascular", ["HYPOTEN", "HYPERTEN", "THROMB", "EMBOL", "HAEMOR", "BLEED"]),
    ("Renal", ["RENAL", "KIDNEY", "URINARY", "NEPH", "BLADDER"]),
]

SYSTEM_ORDER = ["Gastrointestinal", "Nervous system", "Skin", "Respiratory", "General", "Cardiac", "Psychiatric", "Musculoskeletal", "Vascular", "Renal"]


def api_get(params: Dict[str, Any]) -> Dict[str, Any]:
    key = os.getenv("OPENFDA_API_KEY")
    if key:
        params["api_key"] = key
    url = OPENFDA_ENDPOINT + "?" + urllib.parse.urlencode(params, safe=":[]+ TO")
    req = urllib.request.Request(url, headers={"User-Agent": "wymd-dashboard-refresh/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"openFDA request failed {e.code}: {body[:500]}") from e


def add_months(date_value: dt.date, months: int) -> dt.date:
    month_index = date_value.month - 1 + months
    year = date_value.year + month_index // 12
    month = month_index % 12 + 1
    day = min(date_value.day, [31, 29 if year % 4 == 0 and (year % 100 != 0 or year % 400 == 0) else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1])
    return dt.date(year, month, day)


def month_start(date_value: dt.date) -> dt.date:
    return dt.date(date_value.year, date_value.month, 1)


def month_end(date_value: dt.date) -> dt.date:
    return add_months(month_start(date_value), 1) - dt.timedelta(days=1)


def latest_received_date() -> dt.date:
    # Pull one most recent report date to set the rolling 12-month extraction window.
    # If openFDA sorting is temporarily unavailable, fall back to today's date so the
    # script still produces a recent one-year window.
    try:
        data = api_get({"limit": 1, "sort": "receivedate:desc"})
        value = str((data.get("results") or [{}])[0].get("receivedate", ""))
        return dt.datetime.strptime(value, "%Y%m%d").date()
    except Exception as exc:
        print(f"Warning: could not detect latest openFDA receivedate ({exc}); using current date.")
        return dt.date.today()


def date_window() -> Tuple[str, str]:
    manual_start = os.getenv("OPENFDA_START_DATE")
    manual_end = os.getenv("OPENFDA_END_DATE")
    if manual_start and manual_end:
        return manual_start, manual_end
    latest = latest_received_date()
    end = month_end(latest)
    start = month_start(add_months(end, -11))
    return start.strftime("%Y%m%d"), end.strftime("%Y%m%d")


def human_window(start: str, end: str) -> str:
    def fmt_month(value: str) -> str:
        try:
            return dt.datetime.strptime(value, "%Y%m%d").strftime("%b %Y")
        except ValueError:
            return value
    return f"{fmt_month(start)} to {fmt_month(end)} (most recent 12-month reporting window)"


def fetch_events(max_records: int) -> List[Dict[str, Any]]:
    start, end = date_window()
    search = f"receivedate:[{start}+TO+{end}]"
    out: List[Dict[str, Any]] = []
    skip = 0
    limit = 100
    while len(out) < max_records:
        params = {"search": search, "limit": min(limit, max_records - len(out)), "skip": skip}
        try:
            data = api_get(params)
        except RuntimeError as exc:
            if "No matches found" in str(exc) and out:
                break
            raise
        batch = data.get("results", [])
        if not batch:
            break
        out.extend(batch)
        skip += len(batch)
        if len(batch) < limit:
            break
        time.sleep(0.12)
    return out


def norm_text(value: Any) -> str:
    if value is None:
        return ""
    return str(value).strip().upper()


def listify(value: Any) -> List[Any]:
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


def extract_age(patient: Dict[str, Any]) -> int | None:
    raw = patient.get("patientonsetage")
    if raw is None:
        return None
    try:
        age = float(raw)
    except Exception:
        return None
    unit = str(patient.get("patientonsetageunit", "801"))
    # 801 is years in FAERS coding. For other units, keep only plausible year-like values.
    if unit == "800":
        age *= 10
    elif unit == "802":
        age /= 12
    elif unit == "803":
        age /= 52
    elif unit == "804":
        age /= 365
    if 0 <= age <= 120:
        return int(round(age))
    return None


def extract_sex(patient: Dict[str, Any]) -> str | None:
    code = str(patient.get("patientsex", ""))
    if code == "1":
        return "male"
    if code == "2":
        return "female"
    return None


def extract_country(event: Dict[str, Any]) -> str | None:
    vals = [event.get("occurcountry")]
    primary = event.get("primarysource") or {}
    vals.append(primary.get("reportercountry"))
    for v in vals:
        code = norm_text(v)
        if code:
            return code[:2]
    return None


def extract_reactions(patient: Dict[str, Any]) -> List[str]:
    out = []
    for r in listify(patient.get("reaction")):
        if isinstance(r, dict):
            term = norm_text(r.get("reactionmeddrapt"))
            if term:
                out.append(term)
    return out


def extract_ingredients(patient: Dict[str, Any]) -> List[str]:
    out = []
    for d in listify(patient.get("drug")):
        if not isinstance(d, dict):
            continue
        # Prefer primary/secondary suspected products when the field is available.
        char = str(d.get("drugcharacterization", ""))
        if char and char not in {"1", "2"}:
            continue
        names = []
        openfda = d.get("openfda") or {}
        names.extend(listify(openfda.get("substance_name")))
        names.extend(listify(openfda.get("brand_name")))
        if d.get("medicinalproduct"):
            names.append(d.get("medicinalproduct"))
        for n in names:
            val = norm_text(n)
            if val and len(val) > 2:
                out.append(val[:55])
                break
    return list(dict.fromkeys(out))


def body_system(reaction: str) -> str:
    up = norm_text(reaction)
    for system, needles in BODY_SYSTEM_RULES:
        if any(n in up for n in needles):
            return system
    return "General"


def seriousness(event: Dict[str, Any]) -> int:
    keys = ["serious", "seriousnessdeath", "seriousnesslifethreatening", "seriousnesshospitalization", "seriousnessdisabling", "seriousnesscongenitalanomali", "seriousnessother"]
    return sum(1 for k in keys if str(event.get(k, "")) == "1")


def aggregate(events: List[Dict[str, Any]]) -> Dict[str, Any]:
    ingredient_counts: Counter[str] = Counter()
    age_gender = {age: {"age": age, "female": 0, "male": 0} for age in range(0, 121, 2)}
    country_counts: Counter[str] = Counter()
    matrix_counts: Counter[Tuple[str, str]] = Counter()
    reaction_counts: Counter[str] = Counter()
    reaction_serious: Counter[str] = Counter()

    for event in events:
        patient = event.get("patient") or {}
        ingredients = extract_ingredients(patient)
        reactions = extract_reactions(patient)
        for ing in ingredients:
            ingredient_counts[ing] += 1
        age = extract_age(patient)
        sex = extract_sex(patient)
        if age is not None and sex:
            bucket = max(0, min(120, int(round(age / 2) * 2)))
            age_gender[bucket][sex] += 1
        country = extract_country(event)
        if country:
            country_counts[country] += 1
        serious = seriousness(event)
        for rxn in reactions:
            reaction_counts[rxn] += 1
            reaction_serious[rxn] += serious
        for ing in ingredients:
            for rxn in reactions:
                matrix_counts[(ing, body_system(rxn))] += 1

    top_ingredients = [
        {"rank": i + 1, "ingredient": ing, "count": cnt}
        for i, (ing, cnt) in enumerate(ingredient_counts.most_common(20))
    ]
    top_set = {r["ingredient"] for r in top_ingredients}
    max_matrix = max(matrix_counts.values() or [1])
    matrix_rows = []
    for ing in [r["ingredient"] for r in top_ingredients]:
        for sys in SYSTEM_ORDER:
            cnt = matrix_counts[(ing, sys)]
            intensity = 3 if cnt >= max_matrix * 0.45 else 2 if cnt >= max_matrix * 0.20 else 1 if cnt > 0 else 0
            matrix_rows.append({"ingredient": ing, "body_system": sys, "count": cnt, "intensity": intensity})

    country_rows = []
    for code, cnt in country_counts.most_common(25):
        name, lat, lon = COUNTRIES.get(code, (code, 0, 0))
        country_rows.append({"country_code": code, "country_name": name, "latitude": lat, "longitude": lon, "count": cnt})

    reaction_rows = []
    for rxn, cnt in reaction_counts.most_common(80):
        reaction_rows.append({
            "reaction": rxn,
            "body_system": body_system(rxn),
            "count": cnt,
            "severity_score": round(cnt + 4 * reaction_serious[rxn], 2),
        })

    start, end = date_window()
    return {
        "meta": {
            "last_refresh": dt.datetime.utcnow().isoformat(timespec="seconds") + "Z",
            "report_count": len(events),
            "source_window": human_window(start, end),
            "top_ingredients": len(top_ingredients),
        },
        "topIngredients": top_ingredients,
        "ageGender": list(age_gender.values()),
        "countryCounts": country_rows,
        "bodySystemMatrix": matrix_rows,
        "reactionEvents": reaction_rows,
    }


def supabase_request(method: str, table: str, body: Any | None = None, query: str = "") -> Any:
    base = os.environ["SUPABASE_URL"].rstrip("/")
    key = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
    url = f"{base}/rest/v1/{table}{query}"
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("apikey", key)
    req.add_header("Authorization", f"Bearer {key}")
    req.add_header("Content-Type", "application/json")
    req.add_header("Prefer", "resolution=merge-duplicates,return=minimal")
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            txt = res.read().decode("utf-8")
            return json.loads(txt) if txt else None
    except urllib.error.HTTPError as e:
        txt = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Supabase {method} {table} failed {e.code}: {txt[:500]}") from e


def replace_table(table: str, rows: List[Dict[str, Any]]) -> None:
    supabase_request("DELETE", table, query="?select=*")
    if rows:
        # Supabase REST comfortably accepts moderate batches; chunk for safety.
        for i in range(0, len(rows), 500):
            supabase_request("POST", table, rows[i:i+500])


def push_to_supabase(data: Dict[str, Any]) -> None:
    meta_rows = [{"key": k, "value": str(v)} for k, v in data["meta"].items()]
    replace_table("faers_dashboard_meta", meta_rows)
    replace_table("faers_top_ingredients", data["topIngredients"])
    replace_table("faers_age_gender", data["ageGender"])
    replace_table("faers_country_counts", data["countryCounts"])
    replace_table("faers_body_system_matrix", data["bodySystemMatrix"])
    replace_table("faers_reaction_events", data["reactionEvents"])


def main() -> None:
    parser = argparse.ArgumentParser(description="Refresh WYMD openFDA dashboard data.")
    parser.add_argument("--max-records", type=int, default=int(os.getenv("OPENFDA_MAX_RECORDS", "2000")))
    parser.add_argument("--out", default="data/latest_openfda_snapshot.json")
    parser.add_argument("--no-push", action="store_true", help="Only write the local JSON snapshot; do not push to Supabase.")
    args = parser.parse_args()

    events = fetch_events(args.max_records)
    if not events:
        raise SystemExit("No openFDA events returned for the selected window.")
    data = aggregate(events)
    os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    if not args.no_push:
        missing = [k for k in ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"] if not os.getenv(k)]
        if missing:
            raise SystemExit(f"Missing required environment variables: {', '.join(missing)}")
        push_to_supabase(data)
    print(f"Refreshed {len(events)} openFDA reports. Snapshot written to {args.out}.")


if __name__ == "__main__":
    main()
