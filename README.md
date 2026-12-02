# TotDps Meter

A simple DPS meter for Titans of Time. It reads your combat log and shows how much damage you (and your party) are doing.

- Shows damage, DPS and % share for each person
- **Show: You** tracks just you, **Show: Party** tracks you + your party
- Counts your DoTs and your pet's damage as yours (set your pet's name in the settings)
- Click the **+** next to your name to see which spells, DoTs and pet attacks your damage came from
- **Reset** button to start fresh for each fight
- Drag the meter anywhere on screen

## How to install

1. Click the green **Code** button on this page, then **Download ZIP**.
2. Unzip it.
3. In Chrome, go to `chrome://extensions`
4. Turn on **Developer mode** (top right corner).
5. Click **Load unpacked** and pick the `ToTDPSMeter` folder (the one with `manifest.json` in it).
6. Open Titans of Time. The meter shows up on screen.

## Setup

Click the **⚙** button on the meter:

- **Your name** - so your damage shows under your character name instead of "You"
- **Pet name** - so your pet's hits count as yours (the log uses the pet's name, not "Your pet")
- **Party** - one name per line. You can also click the **+ Name** buttons under the meter to add people as they show up.
- **Pause fight timer after** - how many seconds of nobody doing damage before the fight timer stops

## Notes

- The **Log** button shows the last few combat lines and which ones counted as damage. Handy if something isn't adding up.
- The fight timer pauses if nobody does damage for 5 seconds, so standing around doesn't lower your DPS.

## Known limits

These come from the game itself, not the meter:

- **Party members' DoT ticks aren't sent to you**, so their DoT damage can't be counted. Their direct hits still are. Your own DoTs count fine.
- **The game sends at most 35 log lines per update.** On a big pull with a full party, some lines can get dropped before they ever reach the page, so the numbers might come out a little low.
