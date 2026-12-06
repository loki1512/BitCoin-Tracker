"""Pure helpers: CoinGecko client, peak/dip detection, LLM prompt template.

Nothing in here touches the database, so it can be tested on its own.
"""
import os
from datetime import datetime, timezone

import requests

BASE_URL = "https://api.coingecko.com/api/v3"
DEMO_MAX_DAYS = 365  # the Demo plan only serves the last 365 days of history


class CoinGeckoError(Exception):
    """Raised for any problem talking to CoinGecko (message is user-presentable)."""


# --------------------------------------------------------------------------
# CoinGecko
# --------------------------------------------------------------------------
def _get(path, params=None):
    key = os.environ.get("API_KEY")
    if not key:
        raise CoinGeckoError("The API_KEY environment variable is not set.")
    try:
        resp = requests.get(
            f"{BASE_URL}{path}",
            params=params,
            headers={"accept": "application/json", "x-cg-demo-api-key": key},
            timeout=20,
        )
    except requests.RequestException as exc:
        raise CoinGeckoError(f"Could not reach CoinGecko: {exc}") from exc

    if resp.status_code in (401, 403):
        raise CoinGeckoError("CoinGecko rejected the API key (or the requested range is outside the Demo plan).")
    if resp.status_code == 429:
        raise CoinGeckoError("CoinGecko rate limit reached. Try again in a minute.")
    if not resp.ok:
        raise CoinGeckoError(f"CoinGecko returned {resp.status_code}: {resp.text[:200]}")
    return resp.json()


def fetch_history(days):
    """Return [(date, usd_price), ...] sorted by date, one point per UTC day."""
    days = max(2, min(int(days), DEMO_MAX_DAYS))
    data = _get(
        "/coins/bitcoin/market_chart",
        {"vs_currency": "usd", "days": days, "interval": "daily"},
    )
    by_day = {}
    for ts_ms, price in data.get("prices", []):
        day = datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc).date()
        by_day[day] = float(price)  # later timestamps overwrite earlier ones
    return sorted(by_day.items())


def fetch_current_price():
    data = _get("/simple/price", {"ids": "bitcoin", "vs_currencies": "usd"})
    try:
        return float(data["bitcoin"]["usd"])
    except (KeyError, TypeError, ValueError) as exc:
        raise CoinGeckoError("Unexpected response from /simple/price.") from exc


# --------------------------------------------------------------------------
# Peak / dip detection
# --------------------------------------------------------------------------
def clamp(value, low, high):
    return max(low, min(high, value))


def classify_points(prices, window=10, tolerance_pct=3.0, sustain_days=4):
    """Label each point as None, 'peak', 'sustained_peak', 'dip' or 'sustained_dip'.

    A point is a *peak* (*dip*) when it is the highest (lowest) price within
    `window` days on both sides. It is *sustained* when the price stayed within
    `tolerance_pct` % of that extreme for at least `sustain_days` consecutive
    days (the extreme day included), i.e. it plateaued instead of spiking.

    The first and last `window` points are never labelled, because their
    neighbourhood is incomplete and the label could still change.

    Returns a list of (label, run_days) tuples aligned with `prices`.
    """
    n = len(prices)
    tol = tolerance_pct / 100.0
    out = [(None, 0)] * n

    for i in range(window, n - window):
        p = prices[i]
        seg = prices[i - window : i + window + 1]
        if p == max(seg) and p > min(seg):
            kind = "peak"
        elif p == min(seg) and p < max(seg):
            kind = "dip"
        else:
            continue

        def near(q):
            return q >= p * (1 - tol) if kind == "peak" else q <= p * (1 + tol)

        run, j = 1, i - 1
        while j >= 0 and near(prices[j]):
            run, j = run + 1, j - 1
        j = i + 1
        while j < n and near(prices[j]):
            run, j = run + 1, j + 1

        label = f"sustained_{kind}" if run >= sustain_days else kind
        out[i] = (label, run)
    return out


# --------------------------------------------------------------------------
# LLM prompt (editable in the UI; placeholders are filled in by app.js)
# --------------------------------------------------------------------------
DEFAULT_PROMPT_TEMPLATE = """You are a crypto-markets research assistant with live web access.

Find the most important Bitcoin news published on {date} (UTC) that could help explain the price action that day.

Context
- Date: {date}
- BTC price (USD): {price}
- Change vs previous day: {change}
- Chart signal: {signal}

Instructions
1. Search reputable sources (Reuters, Bloomberg, CoinDesk, The Block, Cointelegraph, regulators, official statements).
2. Return 3 to 6 articles. Only include articles you actually found, and never invent or guess a URL. Returning fewer is better than returning a doubtful one.
3. For each article give a short headline and a 1-2 sentence summary of why it could have moved BTC.
4. Output ONLY a valid JSON array with no markdown fences and no commentary, using this schema:
[{"title": "...", "url": "https://...", "summary": "..."}]
"""