const Field = Id => document.getElementById(Id);

async function Fill() {
  const Saved = (await chrome.storage.local.get("Settings")).Settings || {};
  Field("MyName").value = Saved.MyName || "";
  Field("PetName").value = Saved.PetName || "";
  Field("PartyNames").value = (Saved.PartyNames || []).join("\n");
  Field("IdleSeconds").value = Saved.IdleSeconds || 5;
}

function Lines(Text) {
  return Text.split("\n").map(Line => Line.trim()).filter(Boolean);
}

Field("Save").onclick = async () => {
  const Saved = (await chrome.storage.local.get("Settings")).Settings || {};
  await chrome.storage.local.set({
    Settings: {
      ...Saved,
      MyName: Field("MyName").value.trim(),
      PetName: Field("PetName").value.trim(),
      PartyNames: Lines(Field("PartyNames").value),
      IdleSeconds: Number(Field("IdleSeconds").value) || 5
    }
  });
  Field("SavedNote").textContent = "Saved";
  setTimeout(() => (Field("SavedNote").textContent = ""), 1500);
};

Field("ResetMeter").onclick = async () => {
  const [Tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (Tab) chrome.tabs.sendMessage(Tab.id, "ResetMeter").catch(() => {});
};

Fill();
