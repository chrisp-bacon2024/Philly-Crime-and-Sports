"""Chart data for the web report (index.html).

Reads the raw data in Data/, repeats the cleaning steps of the notebook
("Philly Crime Data Exploration.ipynb"), and writes the small,
already-aggregated numbers the report page draws:

    report-data.json

Run from the repository root (needs pandas, numpy and scipy):

    python scripts/export_report_data.py

The notebook also reads "Data/Crime Incidents/Crime Incidents from 2025.csv".
If it's missing, pass --crime-2025 with a CSV of 2025
incidents downloaded from the City of Philadelphia, for example:

    curl -G https://phl.carto.com/api/v2/sql --data-urlencode format=csv \
      --data-urlencode "q=SELECT *, ST_Y(the_geom) AS lat, ST_X(the_geom) AS lng
        FROM incidents_part1_part2
        WHERE dispatch_date_time >= '2025-01-01' AND dispatch_date_time < '2025-02-20'" \
      -o crime-2025.csv
"""

import argparse
import json
import math
from datetime import date
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import pointbiserialr

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "report-data.json"
TZ = "America/New_York"

# Lincoln Financial Field (the notebook's map marker).
LINC = (39.9014, -75.1676)
# Hexagon size for the maps, in degrees of latitude (about 330 m).
HEX = 0.003
KM_PER_DEG_LAT = 111.0


def nfl_time(ts):
    """The notebook's kickoff groups: Early (to 1pm), Afternoon, Prime Time (7pm on)."""
    if ts.hour <= 13:
        return "Early"
    if ts.hour < 19:
        return "Afternoon"
    return "Prime Time"


def load(repo, crime_2025):
    data = repo / "Data"
    crime_files = [data / "Crime Incidents" / f"Crime Incidents from {y}.csv" for y in range(2016, 2025)]
    extra = data / "Crime Incidents" / "Crime Incidents from 2025.csv"
    if extra.exists():
        crime_files.append(extra)
    elif crime_2025:
        crime_files.append(Path(crime_2025))
    else:
        raise SystemExit(f"{extra} is missing: pass --crime-2025 (see the top of this file).")

    cols = ["objectid", "psa", "dispatch_date_time", "location_block", "text_general_code",
            "point_x", "point_y", "lat", "lng"]
    crime = pd.concat([pd.read_csv(f, usecols=cols) for f in crime_files], ignore_index=True)
    games = pd.concat([pd.read_csv(data / "Eagles" / f"nfl-{y}-philadelphia-eagles-UTC.csv")
                       for y in range(2016, 2025)], ignore_index=True)
    return crime, games


def clean_games(games):
    games.columns = games.columns.map(lambda c: c.lower().replace(" ", "_"))
    games["date"] = pd.to_datetime(games["date"], format="%d/%m/%Y %H:%M", utc=True).dt.tz_convert(TZ)
    scores = games["result"].str.split("-", expand=True).astype(int)
    games["home_score"], games["away_score"] = scores[0], scores[1]
    home = games["home_team"] == "Philadelphia Eagles"
    games["eagles_score"] = np.where(home, games["home_score"], games["away_score"])
    games["opp_score"] = np.where(home, games["away_score"], games["home_score"])
    games["opponent"] = np.where(home, games["away_team"], games["home_team"])
    games["home"] = home
    # Draws count as wins, as in the notebook.
    games["eagles_won"] = games["eagles_score"] >= games["opp_score"]
    games["in_philly"] = games["location"] == "Lincoln Financial Field"
    games["game_time"] = games["date"].map(nfl_time)
    games["game_date"] = games["date"].dt.date
    games["playoff"] = games["round_number"].map(lambda r: isinstance(r, str))
    return games


def clean_crime(crime):
    crime["dispatch_date_time"] = pd.to_datetime(crime["dispatch_date_time"], utc=True, format="mixed").dt.tz_convert(TZ)
    # One week after the 2025 Super Bowl (9 February 2025).
    crime = crime[crime["dispatch_date_time"] <= pd.Timestamp("2025-02-16", tz=TZ)]
    crime = crime.dropna(subset=["lat", "lng", "point_x", "point_y", "psa", "location_block"]).copy()
    crime["dispatch_date"] = crime["dispatch_date_time"].dt.date
    # Whole days only. Converting from UTC leaves a few hours of 31 December
    # 2015 and a single report on 16 February 2025, which the notebook keeps;
    # as days they're false outliers (81 and 1 reports), so drop them here.
    crime = crime[(crime["dispatch_date"] >= date(2016, 1, 1)) & (crime["dispatch_date"] <= date(2025, 2, 15))]
    crime["day"] = crime["dispatch_date_time"].dt.day_name()
    crime["nfl_time"] = crime["dispatch_date_time"].map(nfl_time)
    return crime


def haversine_mi(lat, lng):
    """Distance to Lincoln Financial Field in miles (the notebook's Haversine formula)."""
    p1, p2 = np.radians(lat), math.radians(LINC[0])
    dphi = p2 - p1
    dlmb = np.radians(LINC[1] - lng)
    a = np.sin(dphi / 2) ** 2 + np.cos(p1) * math.cos(p2) * np.sin(dlmb / 2) ** 2
    return 2 * 3959 * np.arcsin(np.sqrt(a))


# Display names for the city's crime categories.
TYPE_LABELS = {
    "DRIVING UNDER THE INFLUENCE": "Driving under the influence",
    "Homicide - Criminal": "Homicide",
    "Narcotic / Drug Law Violations": "Narcotics and drug law violations",
    "Other Sex Offenses (Not Commercialized)": "Other sex offenses",
    "Prostitution and Commercialized Vice": "Prostitution and commercialized vice",
    "Vandalism/Criminal Mischief": "Vandalism and criminal mischief",
    "Offenses Against Family and Children": "Offenses against family and children",
}


def type_label(name):
    return TYPE_LABELS.get(name, name[0] + name[1:].lower())


def box(values):
    """Box-plot numbers with 1.5 × IQR whiskers (seaborn's default)."""
    v = np.sort(np.asarray(values, dtype=float))
    q1, med, q3 = np.percentile(v, [25, 50, 75])
    lo_fence, hi_fence = q1 - 1.5 * (q3 - q1), q3 + 1.5 * (q3 - q1)
    inside = v[(v >= lo_fence) & (v <= hi_fence)]
    return {
        "n": int(len(v)), "q1": round(q1, 1), "median": round(med, 1), "q3": round(q3, 1),
        "lo": int(inside.min()), "hi": int(inside.max()), "mean": round(float(v.mean()), 1),
        "outliers": [int(x) for x in v[(v < lo_fence) | (v > hi_fence)]]
    }


def hexbin(lat, lng):
    """Counts per pointy-top hexagon, on a grid scaled so hexagons are regular on the ground."""
    kx = math.cos(math.radians(40))
    x = (lng - LINC[1]) * kx / HEX
    y = (lat - LINC[0]) / HEX
    # Axial coordinates, then cube rounding.
    q = (math.sqrt(3) / 3 * x - y / 3)
    r = (2 / 3 * y)
    cx, cz = q, r
    cy = -cx - cz
    rx, ry, rz = np.round(cx), np.round(cy), np.round(cz)
    dx, dy, dz = np.abs(rx - cx), np.abs(ry - cy), np.abs(rz - cz)
    fix_x = (dx > dy) & (dx > dz)
    fix_y = ~fix_x & (dy > dz)
    rx = np.where(fix_x, -ry - rz, rx)
    ry = np.where(fix_y, -rx - rz, ry)
    rz = np.where(~fix_x & ~fix_y, -rx - ry, rz)
    keys = pd.Series(list(zip(rx.astype(int), rz.astype(int))))
    return keys.value_counts()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default=str(ROOT), help="repository with the Data folder (default: this one)")
    parser.add_argument("--crime-2025")
    args = parser.parse_args()

    crime, games = load(Path(args.repo), args.crime_2025)
    games = clean_games(games)
    crime = clean_crime(crime)

    # ---- Crimes per day, and whether the Eagles played ----
    daily = crime.groupby(["dispatch_date", "day"]).size().reset_index(name="count")
    daily = daily.merge(games, left_on="dispatch_date", right_on="game_date", how="left")
    daily["game"] = daily["opponent"].notna()
    r, p = pointbiserialr(daily["game"], daily["count"])
    print(f"Game day vs crimes per day: r = {r:.4f}, p = {p:.3g} (notebook, with the two partial days: -0.1685)")

    days_out = []
    for row in daily.itertuples():
        entry = [row.dispatch_date.isoformat(), int(row.count)]
        if row.game:
            entry.append({
                "opp": row.opponent, "home": bool(row.home), "us": int(row.eagles_score),
                "them": int(row.opp_score), "won": bool(row.eagles_won), "time": row.game_time,
                "kickoff": f"{row.date.hour % 12 or 12}:{row.date.minute:02d} {'PM' if row.date.hour >= 12 else 'AM'}",
                "playoff": bool(row.playoff), "philly": bool(row.in_philly)
            })
        days_out.append(entry)

    # ---- Correlation by crime type ----
    # Counts per type per day (zero on days without one), against game day.
    all_days = pd.Index(sorted(daily["dispatch_date"]))
    game_flag = daily.set_index("dispatch_date")["game"].reindex(all_days).astype(int)
    per_type = (crime.groupby(["text_general_code", "dispatch_date"]).size()
                .unstack(fill_value=0).reindex(columns=all_days, fill_value=0))
    types = []
    for name, counts in per_type.iterrows():
        total = int(counts.sum())
        if total < 1000:
            continue  # too rare for a daily correlation to mean much
        tr, tp = pointbiserialr(game_flag.values, counts.values)
        types.append({"type": type_label(name), "r": round(float(tr), 3), "p": float(f"{tp:.3g}"),
                      "total": total, "perDay": round(total / len(all_days), 1)})
    types.sort(key=lambda t: t["r"])
    print("Strongest by type:", [(t["type"], t["r"]) for t in types[:3]])

    # ---- Fraud: game days vs weekends ----
    fraud = per_type.loc["Fraud"]
    weekend = pd.Series([d.weekday() >= 5 for d in all_days], index=all_days).astype(int)
    fr_game = pointbiserialr(game_flag.values, fraud.values)[0]
    fr_weekend = pointbiserialr(weekend.values, fraud.values)[0]
    # Game days are almost all weekends: compare fraud on weekend days with and without a game.
    wk = weekend.astype(bool)
    gm = game_flag.astype(bool)
    sunday = pd.Series([d.weekday() == 6 for d in all_days], index=all_days)
    # Sundays in football season (September to early February), with and
    # without a game: the fairest like-for-like comparison.
    season = pd.Series([d.month >= 9 or d.month <= 2 for d in all_days], index=all_days)
    sun_season = sunday & season
    fraud_out = {
        "rGame": round(float(fr_game), 3), "rWeekend": round(float(fr_weekend), 3),
        "gameDaysOnWeekend": int((gm & wk).sum()), "gameDays": int(gm.sum()),
        "mean": {
            "weekday": round(float(fraud[~wk].mean()), 1),
            "weekend": round(float(fraud[wk].mean()), 1),
            "weekendGame": round(float(fraud[wk & gm].mean()), 1),
            "weekendNoGame": round(float(fraud[wk & ~gm].mean()), 1),
            "weekdayGame": round(float(fraud[~wk & gm].mean()), 1),
            "weekdayNoGame": round(float(fraud[~wk & ~gm].mean()), 1),
            "sundayGame": round(float(fraud[sun_season & gm].mean()), 1),
            "sundayNoGame": round(float(fraud[sun_season & ~gm].mean()), 1),
        },
        "sundays": {"game": int((sun_season & gm).sum()), "noGame": int((sun_season & ~gm).sum())},
        "days": [[d.isoformat(), int(c), int(w)] for d, c, w in zip(all_days, fraud.values, weekend.values)]
    }
    print(f"Fraud: r(game) = {fr_game:.3f}, r(weekend) = {fr_weekend:.3f}")

    # ---- Game days: result, kickoff time; and crime by weekday ----
    played = daily[daily["game"]]
    by_day = daily.groupby("day")["count"]
    boxes = {
        "result": [{"label": "Won", **box(played[played["eagles_won"] == True]["count"])},
                   {"label": "Lost", **box(played[played["eagles_won"] == False]["count"])}],
        "time": [{"label": t, **box(played[played["game_time"] == t]["count"])}
                 for t in ["Early", "Afternoon", "Prime Time"]],
        "weekday": [{"label": d, **box(by_day.get_group(d))} for d in ["Sunday", "Monday", "Thursday"]],
    }

    # ---- Maps: all days, and days the Eagles played in Philadelphia ----
    loc = crime[(crime["lat"] > 39.8) & (crime["lat"] < 40.2) & (crime["lng"] > -75.35) & (crime["lng"] < -74.9)]
    home_days = set(games.loc[games["in_philly"], "game_date"])
    home_loc = loc[loc["dispatch_date"].isin(home_days)]
    n_home_days = int(daily["dispatch_date"].isin(home_days).sum())
    # Incidents within half a mile of the stadium, per day.
    near = loc[haversine_mi(loc["lat"].values, loc["lng"].values) <= 0.5]
    near_daily = near.groupby("dispatch_date").size().reindex(all_days, fill_value=0)
    is_home = pd.Series([d in home_days for d in all_days], index=all_days)
    stadium = {
        "radiusMi": 0.5,
        "homeGame": round(float(near_daily[is_home].mean()), 1),
        "otherDays": round(float(near_daily[~is_home].mean()), 1),
    }
    print("Near the stadium:", stadium)
    all_bins = hexbin(loc["lat"].values, loc["lng"].values)
    home_bins = hexbin(home_loc["lat"].values, home_loc["lng"].values)

    def bins_out(series, days):
        # Average incidents per day in each hexagon, so the two maps share a scale.
        return [[int(q), int(r), round(c / days, 3)] for (q, r), c in series.items() if c >= 2]

    out = {
        "source": "City of Philadelphia crime incidents (data.phila.gov) and FixtureDownload Eagles results",
        "range": [daily["dispatch_date"].min().isoformat(), daily["dispatch_date"].max().isoformat()],
        "incidents": int(len(crime)),
        "games": int(daily["game"].sum()),
        "days": int(len(daily)),
        "gameDay": {"r": round(float(r), 3), "p": float(f"{p:.3g}"),
                    "meanGame": round(float(daily.loc[daily["game"], "count"].mean()), 1),
                    "meanNoGame": round(float(daily.loc[~daily["game"], "count"].mean()), 1)},
        "daily": days_out,
        "types": types,
        "fraud": fraud_out,
        "boxes": boxes,
        "map": {
            "hex": HEX, "origin": list(LINC), "kx": round(math.cos(math.radians(40)), 6),
            "stadium": list(LINC), "near": stadium,
            "allDays": int(len(daily)), "homeDays": n_home_days,
            "all": bins_out(all_bins, len(daily)),
            "home": bins_out(home_bins, n_home_days),
        },
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
    print(f"Wrote {OUT.relative_to(ROOT)} ({OUT.stat().st_size // 1024} KB)")


if __name__ == "__main__":
    main()
