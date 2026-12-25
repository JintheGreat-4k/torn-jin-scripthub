# 🕵️ Crime Value

Shows what your nerve is really worth: the average **$ value per nerve** of every crime, calculated
from your own Torn log instead of generic tables. Failed attempts count too, because they cost nerve.

| | |
|---|---|
| Module id | `crime-value` |
| Default | off |
| API access | **Full** (only Full Access keys, or custom keys with this permission, can read your log) |
| API comment | `CrimeValue` |

## Setup

1. Save a **Full Access** key in the 🧩 Hub. More restrictive alternative: a **custom key** with
   `user → log`, `torn → items`, `torn → logcategories` and whatever your other modules need.
2. Switch on **Crime Value** in the hub.
3. Click the **🕵️ Crimes** tab on the left edge of the screen.

The first load reads the last 30 days, 100 log entries per second. Progress is saved; you can
leave the page and it continues next time.

## Usage

| Element | Function |
|---|---|
| Time range | 7 / 30 / 90 days, 1 year or everything (Torn days, UTC). Longer ranges load more of the log |
| Column header | Sort (click again to reverse) |
| Click on a crime | Show its individual actions |
| Drop-down next to an action | Assign the action to another crime |
| ⟳ | Load new log entries now (otherwise at most every 5 minutes) |
| `*` after a rate | Hover for a note: little data, missing nerve information or items without a price |

On Torn's crimes page each crime link gets a badge with your rate for the selected time range.

## Calculation

`$ / nerve = (money gained + items gained − money lost − items lost) ÷ nerve spent`

- Items are valued at Torn's **current** market value, also for older crimes.
- **Not included:** costs of materials and tools bought beforehand (blank DVDs, spray cans, …),
  ammo, crime experience and skill, time in jail or hospital, and organized crimes.
- Actions without nerve cost add their income to the crime but have no rate of their own.
- The log only contains a phrase such as `shoplifting from the Jewelry Store`, not the crime. The
  module recognizes the crime by keywords; unknown phrases are listed under **Other** and can be
  assigned with the drop-down.

## API calls

| Call | Purpose |
|---|---|
| `v2/user/log?cat=…` | Your crime log, 100 entries per request, at most one request per second |
| `v2/torn/logcategories` | Id of the "Crimes" log category (once) |
| `torn/?selections=items` | Item market values (every 12 hours) |

The log is only requested while the window is open or you are on the crimes page. Only daily totals
per action are stored, locally in your browser. Changing the API key starts a new collection.

## Troubleshooting

| Message | Fix |
|---|---|
| `This API key may not read your log` | Save a Full Access key in the 🧩 Hub |
| `daily read limit is reached` | Wait until tomorrow or choose a shorter time range |
| No badges on the crimes page | Torn may have changed its links; the window still works |

## Changelog

- **1.0.0** – First version.
