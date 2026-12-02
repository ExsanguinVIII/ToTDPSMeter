// TotDps Meter - reads the combat log and works out DPS for me + party.
// Everything lives in this one file on purpose, it's not big enough to split up.

const DefaultSettings = {
  MyName: "",
  PetName: "",
  PartyNames: [],
  IdleSeconds: 5,
  ShowMode: "Party", // "You" = just me, "Party" = me + party
  PanelLeft: 20,
  PanelTop: 120
};

// How the game words damage:
//   You cast Cosmic Blast on Truculent Ward damaging them for 220.
//   Timothy Ber performs Savage Lunge hitting Truculent Ward for 87 damage.
//   Truculent Ward recieves 22 damage from Rending Fangs (1)     <- DoT tick
// ("recieves" is spelled wrong in game, matching both just in case they fix it)
//
// DoT tick lines are only ever sent to whoever owns the DoT (you, or you through your pet),
// so they're always ours. Party members' ticks never reach us, so there's no way to count those.
const DirectHit = [
  /^(?<Source>.+?) casts? (?<Ability>.+?) on (?<Target>.+?) damaging them for (?<Amount>[\d,]+)/i,
  /^(?<Source>.+?) performs? (?<Ability>.+?) hitting (?<Target>.+?) for (?<Amount>[\d,]+)/i
];
const DotTick = /^(?<Target>.+?) rec(?:ie|ei)ves? (?<Amount>[\d,]+) (?:periodic )?damage from (?<Ability>.+?)(?:\s*\(\d+\))?[.!]?$/i;

let Settings = { ...DefaultSettings };

// meter state
let Players = new Map(); // name -> { Damage, Hits, MaxHit, Abilities: Map(ability -> damage) }
let ActiveMs = 0;        // time spent actually fighting
let LastHitAt = 0;

let LogBox = null;
let LogObserver = null;
let OldLines = [];
let RecentLines = []; // for the log view: { Text, Hits }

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

function MyLabel() {
  return Settings.MyName || "You";
}

function IsPet(Name) {
  Name = (Name || "").trim().toLowerCase();
  return /^your pet\b/.test(Name) || (Settings.PetName && Name === Settings.PetName.trim().toLowerCase());
}

function CleanName(Name) {
  Name = (Name || "").trim();
  // "You", "Your pet" and the pet's own name ("Fluffy performs ...") all count as me
  if (/^(you|your)\b/i.test(Name) || IsPet(Name)) return MyLabel();
  return Name;
}

function ToNumber(Text) {
  return parseInt((Text || "").replace(/,/g, ""), 10) || 0;
}

// returns { Source, Amount, Ability, Pet?, Dot? } or null
function ParseSentence(Sentence) {
  for (const Pattern of DirectHit) {
    const Found = Sentence.match(Pattern);
    if (!Found) continue;
    // a monster hitting me, my pet or someone in the party isn't damage we're dealing.
    // ("... hitting you for 50 damage." / "... hitting <pet name> for 50 damage.")
    // CleanName turns "you" and the pet name into me, so IsParty catches all three
    if (IsParty(CleanName(Found.groups.Target))) return null;
    const Amount = ToNumber(Found.groups.Amount);
    if (Amount) {
      return {
        Source: CleanName(Found.groups.Source),
        Amount,
        Ability: Found.groups.Ability.trim(),
        Pet: IsPet(Found.groups.Source)
      };
    }
  }

  const Dot = Sentence.match(DotTick);
  if (Dot) {
    // see the note at the top - tick lines only ever come to the owner, so they're mine
    const Amount = ToNumber(Dot.groups.Amount);
    if (Amount) return { Source: MyLabel(), Amount, Ability: Dot.groups.Ability.trim(), Dot: true };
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

  const Player = Players.get(Hit.Source) || { Damage: 0, Hits: 0, MaxHit: 0, Abilities: new Map() };
  Player.Damage += Hit.Amount;
  Player.Hits++;
  Player.MaxHit = Math.max(Player.MaxHit, Hit.Amount);
  Players.set(Hit.Source, Player);

  // keep a running total per ability for the breakdown. Pet stuff and DoT ticks get labelled
  // so "Rending Fangs" from the pet doesn't get lumped in with the DoT it leaves behind
  let Label = Hit.Ability || "Other";
  if (Hit.Pet) Label = "Pet: " + Label;
  if (Hit.Dot) Label += " (DoT)";
  Player.Abilities.set(Label, (Player.Abilities.get(Label) || 0) + Hit.Amount);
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
  // Lines are separated by <br>s. Used to use innerText here, but when the log is hidden
  // (Combat tab open, or the log button off) it's display:none and innerText loses the
  // line breaks - the whole log turned into one line and got counted all over again.
  // Walking the nodes ourselves works the same whether it's visible or not.
  const Lines = [];
  let Current = "";
  for (const Node of LogBox.childNodes) {
    if (Node.nodeName === "BR") {
      Lines.push(Current);
      Current = "";
    } else {
      Current += Node.textContent;
    }
  }
  Lines.push(Current);
  return Lines.map(Line => Line.replace(/\s+/g, " ").trim()).filter(Boolean).slice(-300);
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
    <button data-action="Settings" title="Settings">⚙</button>
  </div>
  <div class="TotSettings" hidden>
    <label>Your name <input data-setting="MyName" placeholder="leave blank to show as You"></label>
    <label>Pet name <input data-setting="PetName" placeholder="so its hits count as yours"></label>
    <label>Party, one name per line <textarea data-setting="PartyNames" rows="3"></textarea></label>
    <label>Pause fight timer after <input data-setting="IdleSeconds" type="number" min="1" max="60"> sec idle</label>
    <button data-action="Save">Save</button>
  </div>
  <div class="TotStatus"></div>
  <div class="TotDebug" hidden></div>
`;

let ShowDebug = false;
let ShowBreakdown = false; // the +/- next to my name

// settings box - fill it from what's saved when it opens, write it back on Save
const SettingsBox = Panel.querySelector(".TotSettings");
const SettingField = Name => SettingsBox.querySelector(`[data-setting="${Name}"]`);

function OpenSettings() {
  SettingField("MyName").value = Settings.MyName;
  SettingField("PetName").value = Settings.PetName;
  SettingField("PartyNames").value = Settings.PartyNames.join("\n");
  SettingField("IdleSeconds").value = Settings.IdleSeconds;
  SettingsBox.hidden = false;
}

function SaveSettingsBox() {
  SaveSettings({
    MyName: SettingField("MyName").value.trim(),
    PetName: SettingField("PetName").value.trim(),
    PartyNames: SettingField("PartyNames").value.split("\n").map(Name => Name.trim()).filter(Boolean),
    IdleSeconds: Number(SettingField("IdleSeconds").value) || 5
  });
  SettingsBox.hidden = true;
}

// 1234 -> "1,234", 15300 -> "15.3k", 2500000 -> "2.50M"
function Short(Value) {
  if (Value >= 1e6) return (Value / 1e6).toFixed(2) + "M";
  if (Value >= 1e4) return (Value / 1e3).toFixed(1) + "k";
  return Math.round(Value).toLocaleString();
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

    // only my row gets the breakdown. We can't see party members' DoT ticks,
    // so a breakdown for them would just be wrong
    const Mine = IsMe(Name);
    if (Mine) {
      const Toggle = document.createElement("button");
      Toggle.className = "TotToggle";
      Toggle.dataset.action = "Breakdown";
      Toggle.textContent = ShowBreakdown ? "−" : "+";
      Toggle.title = "Show where your damage came from";
      Row.querySelector(".TotName").before(Toggle);
    }
    Rows.appendChild(Row);

    if (Mine && ShowBreakdown) {
      const Abilities = [...Player.Abilities.entries()].sort((A, B) => B[1] - A[1]);
      for (const [Ability, Damage] of Abilities) {
        const Line = document.createElement("div");
        Line.className = "TotRow TotAbility";
        Line.innerHTML = `<div class="TotBar"></div><span class="TotName"></span><span class="TotNumbers"></span>`;
        Line.querySelector(".TotBar").style.width = (Damage / Player.Damage) * 100 + "%";
        Line.querySelector(".TotName").textContent = Ability;
        // % here is share of MY damage, not the party's
        Line.querySelector(".TotNumbers").textContent = `${Short(Damage)}  ${Math.round((Damage / Player.Damage) * 100)}%`;
        Rows.appendChild(Line);
      }
    }
  }
  if (Shown.length > 1) {
    const Sum = document.createElement("div");
    Sum.className = "TotTotal";
    Sum.textContent = `Party ${Short(Total / Seconds)}/s · ${Short(Total)} total`;
    Rows.appendChild(Sum);
  }

  // stuff that did damage but isn't in the party list - most likely a party member you haven't added yet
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
  if (Action === "Breakdown") ShowBreakdown = !ShowBreakdown;
  if (Action === "Settings") {
    if (SettingsBox.hidden) OpenSettings();
    else SettingsBox.hidden = true;
  }
  if (Action === "Save") SaveSettingsBox();
  if (Action === "Add") SaveSettings({ PartyNames: [...Settings.PartyNames, Button.dataset.name] });
  // drop focus right away, otherwise the button hangs onto the keyboard -
  // WASD/ability keys stop working and Enter hits Reset again
  Button.blur();
  Render();
});

// keep clicks on the panel from going through to the game.
// (keys are left alone on purpose - the game needs those)
for (const Type of ["mousedown", "pointerdown", "wheel"]) {
  Panel.addEventListener(Type, Event => Event.stopPropagation());
}

// ...except while typing in the settings box, or typing your pet's name walks you around
for (const Type of ["keydown", "keyup", "keypress"]) {
  SettingsBox.addEventListener(Type, Event => {
    Event.stopPropagation();
    if (Event.type === "keydown" && Event.key === "Enter" && Event.target.tagName === "INPUT") SaveSettingsBox();
  });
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
