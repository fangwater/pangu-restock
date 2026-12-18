"""Refresh the public US holiday picker with prophet==1.2.1 and holidays==0.111."""
import json
from pathlib import Path

from prophet.make_holidays import make_holidays_df

names = {
    "New Year's Day": "元旦",
    "Martin Luther King Jr. Day": "马丁·路德·金纪念日",
    "Washington's Birthday": "总统日",
    "Memorial Day": "阵亡将士纪念日",
    "Juneteenth National Independence Day": "六月节",
    "Independence Day": "独立日",
    "Labor Day": "劳动节",
    "Columbus Day": "哥伦布日",
    "Veterans Day": "退伍军人节",
    "Thanksgiving Day": "感恩节",
    "Christmas Day": "圣诞节",
}
dates = make_holidays_df(list(range(2026, 2032)), "US").sort_values("ds")
calendar = {}
for date, holiday in dates.itertuples(index=False):
    name = holiday.removesuffix(" (observed)")
    calendar[date.date().isoformat()] = names.get(name, name) + ("（调休）" if name != holiday else "")
target = Path(__file__).resolve().parents[1] / "web/assets/us-holidays.json"
target.write_text(json.dumps(calendar, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
