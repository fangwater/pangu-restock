"""One offline Prophet fit per US category and snapshot. JSON on stdin/stdout only."""
import json
import logging
import math
import statistics
import sys
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
from prophet import Prophet, __version__


logging.disable(logging.CRITICAL)
DAY = timedelta(days=1)
MIN_HISTORY = 42
PRIOR_DAYS = 14
HORIZON = 730


def period(rules, cat, day):
    day = day.isoformat()
    candidates = [p for p in rules["periods"] if p["categoryId"] in ("", cat)
                  and p["start"] <= day <= p["end"]]
    return max(candidates, key=lambda p: bool(p["categoryId"]), default=None)


def clock(at, zones):
    stamp = datetime.fromisoformat(at)
    if stamp.tzinfo is None:
        raise ValueError("missing time zone")
    return [stamp.astimezone(z) for z in zones]


def partial_samples(data, zones, now, categories):
    """Historical ratio of cumulative to full-day shipments at a matched local time."""
    samples = defaultdict(dict)
    today = min(x.date() for x in now)
    for sample in data.get("samples") or []:
        past = clock(sample["at"], zones)
        day = min(x.date() for x in past)
        if day >= today or (day.weekday() >= 5) != (today.weekday() >= 5):
            continue
        if any(abs((a.replace(tzinfo=None) - b.replace(tzinfo=None)
                    - (today - day)).total_seconds()) > 600 for a, b in zip(now, past)):
            continue
        totals = Counter()
        for r in sample["rows"] or []:
            if r["date"] == day.isoformat() and r["sku"] in categories:
                totals[categories[r["sku"]]] += r["qty"]
        for cat, n in totals.items():
            samples[cat][day] = n
    return samples


def progress(days, history, today):
    ratios = {d: n / history[d] for d, n in days.items() if 0 < n <= history[d]}
    matched = [v for d, v in ratios.items() if d.weekday() == today.weekday()]
    sample = matched if len(matched) >= 3 else list(ratios.values())
    if len(sample) < 3:
        return 0
    median = statistics.median(sample)
    if median < 0.15 or statistics.median(abs(v - median) for v in sample) > 0.15:
        return 0
    return median


def train(frame):
    # Protect trend from one-off US holiday troughs. Forecast holiday size is
    # controlled by the business prior below, never by a second holiday multiplier.
    m = Prophet(weekly_seasonality=True, daily_seasonality=False,
                yearly_seasonality=len(frame) >= 730, seasonality_mode="multiplicative",
                changepoint_prior_scale=0.02, seasonality_prior_scale=0.5,
                holidays_prior_scale=0.05, uncertainty_samples=0)
    m.add_country_holidays(country_name="US")
    m.fit(frame, seed=41)
    return m


def predict(model, days, center, cap):
    forecast = model.predict(pd.DataFrame({"ds": days}))
    trend = forecast["trend"].to_numpy()
    # Limit extrapolation after four weeks. A long lead time should not turn
    # a recent changepoint into indefinite linear growth.
    trend = np.clip(trend, center * (1-cap), center * (1+cap))
    if len(trend) > 28:
        trend[28:] = trend[27]
    weekly = np.maximum(0, 1 + forecast["weekly"].to_numpy())
    weekly /= weekly[:7].mean()
    annual = 1 + forecast["yearly"].to_numpy() if "yearly" in forecast else 1
    return trend, weekly * np.clip(annual, 1-cap, 1+cap)


def backtest(frame, cap, win):
    if len(frame) < MIN_HISTORY + 14:
        return None
    train_set, actual = frame.iloc[:-14], frame.iloc[-14:]
    total = actual.y.sum()
    center = train_set.tail(win).y.mean()
    if total <= 0 or center <= 0:
        return None
    trend, rhythm = predict(train(train_set), actual.ds, center, cap)
    naive = np.tile(train_set.y.to_numpy()[-28:].reshape(4, 7).mean(axis=0), 2)
    def wape(y):
        return round(float(np.abs(y - actual.y.to_numpy()).sum() / total), 4)
    return {"prophet": wape(trend * rhythm), "weekday": wape(naive)}


def posterior(prior, actual, expected, typical):
    # Prior exposure is 14 normal days. Accumulating volume, not daily ratios,
    # gives a quiet weekend less influence than a normal shipping day.
    if typical <= 0 or expected <= 0:
        return prior
    k = PRIOR_DAYS * typical
    return min(10, max(0.01, (k * prior + actual) / (k + expected)))


def fit_category(cat, history, samples, data, local, available):
    cfg, rules = data["config"], data["rules"]
    params = cfg["params"]
    win = params["demandWindow"]
    cap = params["trendCapPct"] / 100
    months = {r["month"]: r["factor"] for r in cfg.get("seasonFactors", [])
              if r["categoryId"] == cat}
    today = date.fromisoformat(data["date"])
    event = period(rules, cat, local)
    since = next((date.fromisoformat(x["start"]) for x in rules["starts"]
                  if x["categoryId"] == cat), date.min)
    # Hold the ongoing event out of the Prophet fit so observations enter once.
    first = min(history)
    start = max(date.fromisoformat(event["start"]), local - 28 * DAY) if event else local
    if event is None:
        # A rolling neutral prior outside configured periods. Never carry a
        # previous event's deviation across the recovery boundary.
        for _ in range(7):
            if (start - first).days <= MIN_HISTORY or period(rules, cat, start - DAY):
                break
            start -= DAY
    if (start - first).days < MIN_HISTORY:
        return None
    dates = pd.date_range(first, start - DAY, freq="D")
    def adjusted(d):
        p = period(rules, cat, d)
        return history[d] / (months.get(d.month, 1) * (p["factor"] if p else 1))
    frame = pd.DataFrame({"ds": dates, "y": [adjusted(d.date()) for d in dates]})
    center = float(frame.tail(win).y.mean())
    if center < params["minDailyForTrend"] or center <= 0 or (frame.y > 0).sum() < 21:
        return None
    score = backtest(frame, cap, win)
    future = pd.date_range(start, today + HORIZON * DAY)
    trend, rhythm = predict(train(frame), future, center, cap)
    cutoff = local - ((local.weekday()-5) % 7 or 7) * DAY
    short = (cutoff-since).days + 1 < max(win, 2*params["trendWindow"])
    # When the whole category has less than a normal day of stock, falling
    # shipments are censored. Keep the weekly shape and the business prior.
    limited = available < center
    unstable = score and min(score["prophet"], score["weekday"]) >= 1
    hold = "stock" if limited else "error" if unstable else ""
    if short or hold:
        trend[:] = center
    # Retain Prophet's weekly profile but damp its growth if the held-out
    # forecast failed to beat the four-week same-weekday benchmark.
    if score and score["prophet"] > score["weekday"]:
        trend = (trend + center) / 2
    progress_today = progress({d: n for d, n in samples.items() if d >= since}, history, local)
    expected = actual = 0
    observations = 0
    for i in range((local-start).days + 1):
        d = start + i*DAY
        if hold or d < since or period(rules, cat, d) is not event:
            continue
        fraction = progress_today if d == local else 1
        if not fraction:
            continue
        baseline = trend[i] * rhythm[i] * months.get(d.month, 1) * fraction
        if baseline < 1:
            continue
        actual += history[d]
        expected += baseline
        observations += 1
    prior = event["factor"] if event else 1
    effective = posterior(prior, actual, expected, center)
    offset = (today-start).days
    if offset < 0:
        return None
    return dict(categoryId=cat, trainedThrough=(start-DAY).isoformat(),
                historyDays=len(frame), backtest=score, trend=round(float(trend[offset]/center), 6),
                curve=np.round((trend*rhythm/center)[offset:], 6).tolist(),
                event=event, prior=prior, effective=round(float(effective), 5),
                observed=observations, actual=int(actual), expected=round(float(expected), 2),
                priorVolume=round(center * PRIOR_DAYS, 3),
                hold=hold, partial=bool(progress_today and not hold and local >= since),
                through=local.isoformat() if progress_today else (local-DAY).isoformat())


def estimate(data):
    zones = [ZoneInfo(z) for z in sorted({w["timezone"] for w in data["config"]["warehouses"]})]
    now = clock(data["at"], zones)
    local = min(x.date() for x in now)
    categories = {x["sku"]: x["categoryId"] for x in data["skus"]}
    history = defaultdict(Counter)
    for r in data["outbound"]:
        history[categories[r["sku"]]][date.fromisoformat(r["date"])] += r["qty"]
    stocked = Counter()
    for x in data["stock"]:
        stocked[categories[x["sku"]]] += max(0, x["available"] - x["locked"])
    samples = partial_samples(data, zones, now, categories)
    models = []
    failed = 0
    for cat, rows in history.items():
        try:
            result = fit_category(cat, rows, samples[cat], data, local, stocked[cat])
            if result and all(math.isfinite(n) for n in result["curve"]):
                models.append(result)
        except (ValueError, RuntimeError, ArithmeticError):
            failed += 1
    return dict(engine="Prophet", version=__version__, priorDays=PRIOR_DAYS,
                local=local.isoformat(), categories=models, failed=failed)


if __name__ == "__main__":
    print(json.dumps(estimate(json.load(sys.stdin)), allow_nan=False, separators=(",", ":")))
