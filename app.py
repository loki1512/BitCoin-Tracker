import logging
import os
from datetime import date, datetime, timedelta, timezone

from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger
from dotenv import load_dotenv
from flask import Flask, jsonify, render_template, request
from sqlalchemy import func

load_dotenv()

from models import NewsItem, PricePoint, db  # noqa: E402
from helpers import (  # noqa: E402  (after load_dotenv so API_KEY is available)
    DEFAULT_PROMPT_TEMPLATE,
    DEMO_MAX_DAYS,
    CoinGeckoError,
    classify_points,
    clamp,
    fetch_current_price,
    fetch_history,
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("bitcointracker")

app = Flask(__name__)
app.config["SQLALCHEMY_DATABASE_URI"] = os.environ.get("DATABASE_URL", "sqlite:///bitcoin.db")
db.init_app(app)


# --------------------------------------------------------------------------
# Data sync (startup backfill + nightly pull)
# --------------------------------------------------------------------------
def utc_today():
    return datetime.now(timezone.utc).date()


def upsert_prices(rows):
    """rows: iterable of (date, price). Inserts new days, updates existing ones."""
    existing = {p.date: p for p in PricePoint.query.all()}
    for day, price in rows:
        if day in existing:
            existing[day].price = price
        else:
            db.session.add(PricePoint(date=day, price=price))
    db.session.commit()


def sync_history():
    """First run: load a year of history. Later runs: fill any days we missed."""
    last = db.session.query(func.max(PricePoint.date)).scalar()
    if last is None:
        days = DEMO_MAX_DAYS
    else:
        gap = (utc_today() - last).days
        if gap <= 0:
            return 0
        days = min(gap + 1, DEMO_MAX_DAYS)
    rows = fetch_history(days)
    upsert_prices(rows)
    log.info("History sync stored %d daily points", len(rows))
    return len(rows)


def record_current_price():
    price = fetch_current_price()
    upsert_prices([(utc_today(), price)])
    log.info("Stored current BTC price %.2f for %s", price, utc_today())
    return price


def nightly_job():
    with app.app_context():
        try:
            sync_history()  # covers nights the server was off
            record_current_price()
        except CoinGeckoError as exc:
            log.error("Nightly pull failed: %s", exc)


# --------------------------------------------------------------------------
# Routes
# --------------------------------------------------------------------------
@app.get("/")
def index():
    return render_template("index.html")


@app.get("/api/config")
def api_config():
    return jsonify(
        {
            "prompt_template": DEFAULT_PROMPT_TEMPLATE,
            "detection": {"window": 10, "tolerance": 3.0, "sustain": 4},
        }
    )


@app.get("/api/prices")
def api_prices():
    window = clamp(request.args.get("window", 10, type=int), 2, 60)
    tolerance = clamp(request.args.get("tolerance", 3.0, type=float), 0.1, 25.0)
    sustain = clamp(request.args.get("sustain", 4, type=int), 2, 60)

    rows = PricePoint.query.order_by(PricePoint.date).all()
    signals = classify_points([r.price for r in rows], window, tolerance, sustain)
    news_counts = dict(
        db.session.query(NewsItem.date, func.count(NewsItem.id)).group_by(NewsItem.date).all()
    )

    points = []
    for i, row in enumerate(rows):
        prev = rows[i - 1].price if i else None
        label, run = signals[i]
        points.append(
            {
                "date": row.date.isoformat(),
                "price": round(row.price, 2),
                "change_pct": round((row.price / prev - 1) * 100, 2) if prev else None,
                "signal": label,
                "run_days": run,
                "news_count": news_counts.get(row.date, 0),
            }
        )
    return jsonify({"points": points})


@app.post("/api/refresh")
def api_refresh():
    try:
        sync_history()
        price = record_current_price()
    except CoinGeckoError as exc:
        return jsonify({"error": str(exc)}), 502
    return jsonify({"price": price})


def parse_day(value):
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        return None


def clean_news(raw, default_day):
    """Validate one news dict; returns (NewsItem-kwargs, None) or (None, error)."""
    if not isinstance(raw, dict):
        return None, "item is not an object"
    day = parse_day(raw.get("date") or default_day)
    title = str(raw.get("title") or raw.get("heading") or raw.get("headline") or "").strip()
    url = str(raw.get("url") or raw.get("link") or "").strip()
    summary = str(raw.get("summary") or "").strip()
    if day is None:
        return None, "invalid date"
    if not title:
        return None, "missing title"
    if not url.lower().startswith(("http://", "https://")):
        return None, f"invalid url for '{title[:40]}'"
    return {"date": day, "title": title[:300], "url": url[:1000], "summary": summary}, None


def add_news(items, default_day):
    added, skipped, errors = [], 0, []
    for idx, raw in enumerate(items, start=1):
        data, err = clean_news(raw, default_day)
        if err:
            errors.append(f"#{idx}: {err}")
            continue
        if NewsItem.query.filter_by(date=data["date"], url=data["url"]).first():
            skipped += 1
            continue
        item = NewsItem(**data)
        db.session.add(item)
        added.append(item)
    db.session.commit()
    return {"added": len(added), "skipped_duplicates": skipped, "errors": errors}


@app.get("/api/news")
def api_news_list():
    day = parse_day(request.args.get("date", ""))
    if day is None:
        return jsonify({"error": "date must be YYYY-MM-DD"}), 400
    items = NewsItem.query.filter_by(date=day).order_by(NewsItem.id).all()
    return jsonify({"items": [n.to_dict() for n in items]})


@app.post("/api/news")
def api_news_add():
    body = request.get_json(silent=True) or {}
    result = add_news([body], body.get("date"))
    status = 400 if result["errors"] else 201
    return jsonify(result), status


@app.post("/api/news/bulk")
def api_news_bulk():
    body = request.get_json(silent=True)
    default_day = body.get("date") if isinstance(body, dict) else None
    items = body.get("items") if isinstance(body, dict) else body
    if not isinstance(items, list) or not items:
        return jsonify({"error": "Expected a non-empty JSON array of articles."}), 400
    result = add_news(items, default_day)
    return jsonify(result), (400 if result["errors"] and not result["added"] else 200)


@app.delete("/api/news/<int:news_id>")
def api_news_delete(news_id):
    item = db.session.get(NewsItem, news_id)
    if item is None:
        return jsonify({"error": "not found"}), 404
    db.session.delete(item)
    db.session.commit()
    return "", 204


# --------------------------------------------------------------------------
# Startup
# --------------------------------------------------------------------------
def start():
    with app.app_context():
        db.create_all()
        try:
            sync_history()
        except CoinGeckoError as exc:
            log.error("Startup history sync failed: %s", exc)

    scheduler = BackgroundScheduler(timezone="UTC")
    scheduler.add_job(
        nightly_job,
        CronTrigger(
            hour=int(os.environ.get("NIGHTLY_HOUR", 0)),
            minute=int(os.environ.get("NIGHTLY_MINUTE", 5)),
            timezone="UTC",
        ),
        id="nightly_price",
        misfire_grace_time=3600,
        coalesce=True,
    )
    scheduler.start()


if __name__ == "__main__":
    start()
    # use_reloader=False: the reloader would run start() twice (two schedulers).
    app.run(debug=True, use_reloader=False, port=5000)