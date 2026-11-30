// TotDps Meter - reads the combat log and works out DPS for me + party.
// Everything lives in this one file on purpose, it's not big enough to split up.

const DefaultSettings = {
  MyName: "",
  PartyNames: [],
  IdleSeconds: 5,
  ShowMode: "Party", // "You" = just me, "Party" = me + party
  PanelLeft: 20,
  PanelTop: 120
};

// How the game words damage:
//   You cast Cosmic Blast on Truculent Ward damaging them for 220.
//   Timothy Ber performs Savage Lunge hitting Truculent Ward for 87 damage.
//   Truculent Ward recieves 22 damage from Rending Fangs (1)     <- DoT tick, no caster in the line
// ("recieves" is spelled wrong in game, matching both just in case they fix it)
const DirectHit = [
  /^(?<Source>.+?) casts? (?<Ability>.+?) on (?<Target>.+?) damaging them for (?<Amount>[\d,]+)/i,
  /^(?<Source>.+?) performs? (?<Ability>.+?) hitting (?<Target>.+?) for (?<Amount>[\d,]+)/i
];
const DotTick = /^(?<Target>.+?) rec(?:ie|ei)ves? (?<Amount>[\d,]+) (?:periodic )?damage from (?<Ability>.+?)(?:\s*\(\d+\))?[.!]?$/i;

// "You cast the periodic effect Mental Agony on Truculent Ward." - remember who cast what
// so the DoT ticks later can be credited to them
const CastLine = /^(?<Source>.+?) (?:casts?|performs?) (?:the periodic effect )?(?<Ability>.+?) (?:on|hitting) (?<Target>.+?)(?: damaging| for|[.!]|$)/i;

let Settings = { ...DefaultSettings };

// meter state
let Players = new Map(); // name -> { Damage, Hits, MaxHit }
let ActiveMs = 0;        // time spent actually fighting
let LastHitAt = 0;
let AbilityOwners = new Map(); // "ability|target" and "ability" -> who cast it

let LogBox = null;
let LogObserver = null;
let OldLines = [];
let RecentLines = []; // for the log view: { Text, Result }

// ---------- settings ----------

async function LoadSettings() {
  const Saved = await chrome.storage.local.get("Settings");
  Settings = { ...DefaultSettings, ...(Saved.Settings || {}) };
}

function SaveSettings(Changes) {
  Settings = { ...Settings, ...Changes };
  chrome.storage.local.set({ Settings });
}

// ---------- parsing ----------

function CleanName(Name) {
  Name = (Name || "").trim();
  // "You" and "Your pet" both count as me
  if (/^(you|your)\b/i.test(Name)) return Settings.MyName || "You";
  return Name;
}

function ToNumber(Text) {
  return parseInt((Text || "").replace(/,/g, ""), 10) || 0;
}

function OwnerKey(Ability, Target) {
  return (Ability + "|" + (Target || "")).toLowerCase().trim();
}

// returns { Source, Amount, Ability } or null
function ParseSentence(Sentence) {
  const Cast = Sentence.match(CastLine);
  if (Cast) {
    const Source = CleanName(Cast.groups.Source);
    AbilityOwners.set(OwnerKey(Cast.groups.Ability, Cast.groups.Target), Source);
    AbilityOwners.set(OwnerKey(Cast.groups.Ability), Source);
  }

  for (const Pattern of DirectHit) {
    const Found = Sentence.match(Pattern);
    if (Found) {
      const Amount = ToNumber(Found.groups.Amount);
      if (Amount) return { Source: CleanName(Found.groups.Source), Amount, Ability: Found.groups.Ability };
    }
  }

  const Dot = Sentence.match(DotTick);
  if (Dot) {
    const Ability = Dot.groups.Ability.trim();
    const Owner = AbilityOwners.get(OwnerKey(Ability, Dot.groups.Target)) || AbilityOwners.get(OwnerKey(Ability));
    const Amount = ToNumber(Dot.groups.Amount);
    // if we never saw who cast it, list it under the ability name so it's not just lost
    if (Amount) return { Source: Owner || Ability + " (DoT)", Amount, Ability, Dot: true };
  }
  return null;
}

// one log line can have a couple sentences in it, e.g.
// "You cast Mental Agony on X damaging them for 188. You cast the periodic effect Mental Agony on X."
function ParseLine(Line) {
  const Hits = [];
  for (const Sentence of Line.split(/(?<=[.!?])\s+(?=[A-Z])/)) {
    const Hit = ParseSentence(Sentence.trim());
    if (Hit) Hits.push(Hit);
  }
  return Hits;
}

function AddHit(Hit) {
  const Now = Date.now();
  // only count the gap as fight time if it's short, so standing around doesn't tank the number
  if (LastHitAt && Now - LastHitAt <= Settings.IdleSeconds * 1000) ActiveMs += Now - LastHitAt;
  LastHitAt = Now;

  const Player = Players.get(Hit.Source) || { Damage: 0, Hits: 0, MaxHit: 0 };
  Player.Damage += Hit.Amount;
  Player.Hits++;
  Player.MaxHit = Math.max(Player.MaxHit, Hit.Amount);
  Players.set(Hit.Source, Player);
}

function ResetMeter() {
  Players = new Map();
  ActiveMs = 0;
  LastHitAt = 0;
  RecentLines = [];
  Render();
}

function InCombat() {
  return LastHitAt && Date.now() - LastHitAt <= Settings.IdleSeconds * 1000;
}

function FightSeconds() {
  let Ms = ActiveMs;
  if (InCombat()) Ms += Date.now() - LastHitAt;
  return Math.max(Ms, 1000) / 1000;
}

function IsMe(Name) {
  const Lower = Name.toLowerCase();
  return Lower === "you" || Lower === (Settings.MyName || "").toLowerCase();
}

function IsParty(Name) {
  return IsMe(Name) || Settings.PartyNames.some(Member => Member.toLowerCase() === Name.toLowerCase());
}

// ---------- reading the combat log ----------

// The game's combat log window is #wcombatlog, the lines live in #wcombatlog_text.
// Going by id means it doesn't matter where anyone has dragged their UI.
const LogId = "wcombatlog_text";

function ReadLines() {
  if (!LogBox) return [];
  // lines are separated by line breaks, so innerText gives one line per row
  return (LogBox.innerText || "")
    .split("\n").map(Line => Line.replace(/\s+/g, " ").trim()).filter(Boolean).slice(-300);
}

// Figure out which lines are new. Handles the log being appended to,
// trimmed from the top, or fully re-rendered.
function NewLines(Before, After) {
  for (let Skip = 0; Skip < Before.length; Skip++) {
    const Left = Before.length - Skip;
    if (Left > After.length) continue;
    let Same = true;
    for (let Index = 0; Index < Left; Index++) {
      if (Before[Skip + Index] !== After[Index]) { Same = false; break; }
    }
    if (Same) return After.slice(Left);
  }
  // nothing lines up - probably the log got swapped out, don't count old history
  return Before.length && After.length > 5 ? [] : After;
}

let CheckQueued = false;
function QueueCheck() {
  if (CheckQueued) return;
  CheckQueued = true;
  setTimeout(() => {
    CheckQueued = false;
    const Lines = ReadLines();
    for (const Line of NewLines(OldLines, Lines)) {
      const Hits = ParseLine(Line);
      Hits.forEach(AddHit);
      RecentLines.push({ Text: Line, Hits });
    }
    RecentLines = RecentLines.slice(-20);
    OldLines = Lines;
    Render();
  }, 150);
}

function HookLog() {
  if (LogBox && document.contains(LogBox)) return;
  if (LogObserver) LogObserver.disconnect();
  LogBox = document.getElementById(LogId);
  if (!LogBox) return;
  OldLines = ReadLines(); // don't count whatever was already there
  LogObserver = new MutationObserver(QueueCheck);
  LogObserver.observe(LogBox, { childList: true, subtree: true, characterData: true });
}

// ---------- panel ----------

const Panel = document.createElement("div");
Panel.id = "TotDpsPanel";
Panel.innerHTML = `
  <div class="TotHeader"><span>DPS</span><span class="TotClock">0:00</span></div>
  <div class="TotRows"></div>
  <div class="TotOthers"></div>
  <div class="TotButtons">
    <button data-action="Reset">Reset</button>
    <button data-action="Mode"></button>
    <button data-action="Debug">Log</button>
  </div>
  <div class="TotStatus"></div>
  <div class="TotDebug" hidden></div>
`;

let ShowDebug = false;

function Short(Number) {
  if (Number >= 1e6) return (Number / 1e6).toFixed(2) + "M";
  if (Number >= 1e4) return (Number / 1e3).toFixed(1) + "k";
  return Math.round(Number).toLocaleString();
}

function Render() {
  const Seconds = FightSeconds();
  const Sorted = [...Players.entries()].sort((A, B) => B[1].Damage - A[1].Damage);
  const JustMe = Settings.ShowMode === "You";
  const Shown = Sorted.filter(([Name]) => (JustMe ? IsMe(Name) : IsParty(Name)));
  // only offer the "+ add to party" buttons in party mode
  const Others = JustMe ? [] : Sorted.filter(([Name]) => !IsParty(Name)).slice(0, 6);
  const Total = Shown.reduce((Sum, [, Player]) => Sum + Player.Damage, 0);
  const Top = Shown[0]?.[1].Damage || 1;

  const Clock = Math.floor(Seconds);
  Panel.querySelector(".TotClock").textContent =
    `${Math.floor(Clock / 60)}:${String(Clock % 60).padStart(2, "0")}` + (InCombat() ? " ⚔" : "");

  const Rows = Panel.querySelector(".TotRows");
  Rows.innerHTML = "";
  if (!Shown.length) Rows.innerHTML = `<div class="TotEmpty">No damage yet</div>`;
  for (const [Name, Player] of Shown) {
    const Row = document.createElement("div");
    Row.className = "TotRow";
    Row.title = `${Player.Hits} hits, biggest ${Short(Player.MaxHit)}`;
    Row.innerHTML = `<div class="TotBar"></div><span class="TotName"></span><span class="TotNumbers"></span>`;
    Row.querySelector(".TotBar").style.width = (Player.Damage / Top) * 100 + "%";
    Row.querySelector(".TotName").textContent = Name;
    Row.querySelector(".TotNumbers").textContent =
      `${Short(Player.Damage)}  ${Short(Player.Damage / Seconds)}/s  ${Math.round((Player.Damage / Total) * 100)}%`;
    Rows.appendChild(Row);
  }
  if (Shown.length > 1) {
    const Sum = document.createElement("div");
    Sum.className = "TotTotal";
    Sum.textContent = `Party ${Short(Total / Seconds)}/s · ${Short(Total)} total`;
    Rows.appendChild(Sum);
  }

  // stuff that did damage but isn't in the party list (party member you haven't added, or an unknown DoT)
  const OthersBox = Panel.querySelector(".TotOthers");
  OthersBox.innerHTML = "";
  for (const [Name, Player] of Others) {
    const Add = document.createElement("button");
    Add.dataset.action = "Add";
    Add.dataset.name = Name;
    Add.textContent = `+ ${Name} (${Short(Player.Damage)})`;
    Add.title = "Add to party";
    OthersBox.appendChild(Add);
  }

  Panel.querySelector('[data-action="Mode"]').textContent = "Show: " + (JustMe ? "You" : "Party");
  Panel.querySelector(".TotStatus").textContent = LogBox ? "Reading combat log" : "Looking for the combat log...";

  const Debug = Panel.querySelector(".TotDebug");
  Debug.hidden = !ShowDebug;
  if (ShowDebug) {
    Debug.innerHTML = "";
    if (!RecentLines.length) Debug.innerHTML = `<div class="TotLine">Nothing new yet</div>`;
    for (const Entry of RecentLines) {
      const Line = document.createElement("div");
      Line.className = "TotLine " + (Entry.Hits.length ? "TotHit" : "TotMiss");
      Line.textContent = Entry.Text;
      for (const Hit of Entry.Hits) {
        const Tag = document.createElement("span");
        Tag.className = "TotTag";
        Tag.textContent = `${Hit.Source} +${Short(Hit.Amount)}${Hit.Dot ? " DoT" : ""}`;
        Line.appendChild(Tag);
      }
      Debug.appendChild(Line);
    }
    Debug.scrollTop = Debug.scrollHeight;
  }
}

Panel.addEventListener("click", Event => {
  const Button = Event.target.closest("button");
  if (!Button) return;
  const Action = Button.dataset.action;
  if (Action === "Reset") ResetMeter();
  if (Action === "Mode") SaveSettings({ ShowMode: Settings.ShowMode === "You" ? "Party" : "You" });
  if (Action === "Debug") ShowDebug = !ShowDebug;
  if (Action === "Add") SaveSettings({ PartyNames: [...Settings.PartyNames, Button.dataset.name] });
  Render();
});

// keep clicks/keys on the panel from going through to the game
for (const Type of ["mousedown", "pointerdown", "wheel", "keydown"]) {
  Panel.addEventListener(Type, Event => Event.stopPropagation());
}

// dragging by the header
Panel.querySelector(".TotHeader").addEventListener("mousedown", Start => {
  const OffsetX = Start.clientX - Panel.offsetLeft;
  const OffsetY = Start.clientY - Panel.offsetTop;
  const Move = Event => {
    Panel.style.left = Event.clientX - OffsetX + "px";
    Panel.style.top = Event.clientY - OffsetY + "px";
  };
  const Stop = () => {
    window.removeEventListener("mousemove", Move);
    window.removeEventListener("mouseup", Stop);
    SaveSettings({ PanelLeft: Panel.offsetLeft, PanelTop: Panel.offsetTop });
  };
  window.addEventListener("mousemove", Move);
  window.addEventListener("mouseup", Stop);
});

// ---------- start ----------

chrome.storage.onChanged.addListener(async () => {
  await LoadSettings();
  Render();
});

chrome.runtime.onMessage.addListener(Message => {
  if (Message === "ResetMeter") ResetMeter();
});

(async () => {
  await LoadSettings();
  Panel.style.left = Settings.PanelLeft + "px";
  Panel.style.top = Settings.PanelTop + "px";
  document.body.appendChild(Panel);
  HookLog();
  setInterval(HookLog, 2000); // log box can get re-created when the UI changes
  setInterval(Render, 500);
  Render();
})();
