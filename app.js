import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3/dist/transformers.min.js";
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { stylizeTranscript } from "./transcript-style.js";

// Never fall back to a locally-hosted model dir; always fetch from the HF hub (then cache).
env.allowLocalModels = false;

// ---- Supabase (real accounts) ----
// The anon key is meant to be public — it's embedded in every Supabase client-side
// app by design, and on its own can only do what the project's Row Level Security
// policies allow. The secret service_role key (which bypasses RLS) never belongs
// here. Notes themselves stay local in IndexedDB; this only wires up real sign-up
// and sign-in, not note syncing.
const SUPABASE_URL = "https://nopvqaurdvpelbxsjiwa.supabase.co";
const SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5vcHZxYXVyZHZwZWxieHNqaXdhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUxNjQ2ODIsImV4cCI6MjEwMDc0MDY4Mn0.skfVUZauk4HIzDv7-c1NVUmvxK4TNiU0HZgfhdIWd0s";
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// ---- PWA: offline app-shell caching + installability ----
if ("serviceWorker" in navigator) {
  // sw.js's own skipWaiting() + clients.claim() mean EVERY fresh load — including
  // the very first visit ever, with no previous service worker at all — races its
  // own registration being claimed, which fires this exact "controllerchange"
  // event even though nothing actually changed. Reloading unconditionally on that
  // (as this used to) turned that harmless first claim into a real reload, and
  // since the reloaded page hits the exact same race, it reloaded again, and
  // again — an honest-to-god infinite reload loop, visible as the splash screen
  // restarting over and over for 15-20+ seconds before timing happened to let one
  // load finally get far enough for the model to finish and the app to settle.
  // Recording whether THIS page already had a controller before anything changed
  // is what tells "a real new version just took over" (worth reloading for, so a
  // deploy doesn't sit one refresh behind on a tab that was already open) apart
  // from "I'm just being claimed for the first time" (not an update — never
  // reload for it).
  //
  // That fixed the first-visit case, but not a tab left open across several
  // deploys (e.g. backgrounded for a while): catching up can legitimately fire
  // controllerchange again on a LATER reload, not just the first one — and a
  // plain in-memory guard resets to false on every single one of those reloads,
  // so it does nothing to stop that chain. sessionStorage is what actually
  // survives the reload it triggers (and only that reload — a genuinely new tab
  // starts with none of this, which is exactly why closing the tab and opening a
  // fresh one was the only thing that broke the loop before this fix).
  const hadControllerAtLoad = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadControllerAtLoad || sessionStorage.getItem("swReloaded")) return;
    sessionStorage.setItem("swReloaded", "1");
    window.location.reload();
  });

  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("sw.js")
      .then((reg) => reg.update())
      .catch((err) => {
        console.error("Service worker registration failed:", err);
      });
  });
}

// ---- App height: track the real visible viewport, not just 100dvh ----
// `100dvh` shrinks for browser chrome (the URL bar hiding/showing) but on iOS
// Safari it does NOT shrink for the on-screen keyboard — the layout viewport stays
// full-height, only the separate "visual viewport" shrinks. .app was sized with
// 100dvh and the composer (with the type-a-thought input) is pinned to its bottom
// edge, so opening the keyboard left the input positioned behind/under the
// keyboard, off the visible area entirely, with nothing to scroll it into view.
// Tracking visualViewport's height directly and feeding it into a CSS variable
// keeps .app's real box matched to what's actually visible at all times.
function syncAppHeight() {
  const h = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
  document.documentElement.style.setProperty("--app-height", `${h}px`);
}
syncAppHeight();
window.addEventListener("resize", syncAppHeight);
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", syncAppHeight);
}

// ---- IndexedDB storage ----
const DB_NAME = "voice-notes-db";
const STORE_NAME = "notes";

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveNote(note) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(note);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function deleteNoteById(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function getAllNotes() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => resolve(req.result.sort((a, b) => b.createdAt - a.createdAt));
    req.onerror = () => reject(req.error);
  });
}

// ---- DOM refs ----
const recordBtn = document.getElementById("recordBtn");
const statusEl = document.getElementById("status");
const notesFeed = document.getElementById("notesFeed");
const notesFeedWrap = document.querySelector(".notes-feed-wrap");
const notesList = document.getElementById("notesList");
const vomitHereScreen = document.getElementById("vomitHereScreen");
const waveformCanvas = document.getElementById("waveformCanvas");
const appEl = document.querySelector(".app");

// .app should never actually scroll — its own overflow:hidden exists purely to
// clip the oversized decorative splat (see the comment on .app in style.css), not
// to make .app itself a scroll container. But on a short viewport (e.g. a phone in
// landscape) .app's content can be taller than .app's own box, and focusing
// typeInput then triggers the browser's native "scroll the focused element into
// view," which scrolls .app internally — and since it's not meant to scroll at
// all, nothing (blur, closing the form, rotating back) ever resets it, so the
// header/menu could end up permanently hidden above the visible area for the rest
// of the session. Snapping any such scroll straight back to 0 keeps .app pinned in
// place regardless of what tried to move it.
appEl.addEventListener("scroll", () => {
  if (appEl.scrollTop !== 0) appEl.scrollTop = 0;
});

const composer = document.querySelector(".composer");
const recordSplat = document.getElementById("recordSplat");
const topbar = document.querySelector(".topbar");
const pullIndicator = document.getElementById("pullIndicator");
const pullSpinner = pullIndicator.querySelector(".pull-spinner");
const menuBtn = document.getElementById("menuBtn");
const menuDrawer = document.getElementById("menuDrawer");
const menuScrim = document.getElementById("menuScrim");
const composerLabelSlot = document.getElementById("composerLabelSlot");
const typeForm = document.getElementById("typeForm");
const typeInput = document.getElementById("typeInput");
const typeSubmitBtn = typeForm.querySelector(".type-submit");
const toggleTypingBtn = document.getElementById("toggleTypingBtn");
const toggleTypingLabel = document.getElementById("toggleTypingLabel");
const toggleTypingIcon = document.getElementById("toggleTypingIcon");
const toggleTypingSubtitle = document.getElementById("toggleTypingSubtitle");
const createAccountBtn = document.getElementById("createAccountBtn");
const loginScreen = document.getElementById("loginScreen");
const loginBackBtn = document.getElementById("loginBackBtn");
const loginEmailForm = document.getElementById("loginEmailForm");
const loginEmailInput = document.getElementById("loginEmailInput");
const loginEmailSubmitBtn = document.getElementById("loginEmailSubmitBtn");
const loginStatus = document.getElementById("loginStatus");
const loginCheckEmail = document.getElementById("loginCheckEmail");
const loginSentEmail = document.getElementById("loginSentEmail");
const loginResendBtn = document.getElementById("loginResendBtn");
const loginCheckEmailStatus = document.getElementById("loginCheckEmailStatus");
const appleSignInBtn = document.getElementById("appleSignInBtn");
const accountStatus = document.getElementById("accountStatus");
const micSettingsSubtitle = document.getElementById("micSettingsSubtitle");
const accountBtnLabel = document.getElementById("accountBtnLabel");
const accountBtnIcon = document.getElementById("accountBtnIcon");
const splashScreen = document.getElementById("splashScreen");
const restartBtn = document.getElementById("restartBtn");
const logoWord = document.querySelector(".logo-word");
const logoVomit = document.querySelector(".logo-vomit");

// "Restart" doubles as a manual "get me the latest version" escape hatch — a plain
// reload can still show a stale app shell if the service worker's cache hasn't
// caught up yet, which has been the recurring snag while iterating on this app.
restartBtn.addEventListener("click", async () => {
  if ("serviceWorker" in navigator) {
    const regs = await navigator.serviceWorker.getRegistrations();
    await Promise.all(regs.map((reg) => reg.unregister()));
  }
  if ("caches" in window) {
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => caches.delete(key)));
  }
  // Consumed once by renderNotes() on the very next load — Force Refresh always
  // drops you back on the "vomit here" screen, existing notes or not, rather than
  // only showing it when the list happens to be empty. A URL param survives the
  // unregister-then-reload sequence above more reliably than sessionStorage did —
  // that combination raced against whichever service worker was still in control
  // of this page for the reload itself, and sometimes ate the flag.
  const restartUrl = new URL(window.location.href);
  restartUrl.searchParams.set("forceVomit", "1");
  window.location.href = restartUrl.toString();
});

// ---- Header logo: spontaneous tilt ----
// Every 90s, replay the hover tilt on its own — "word" first, "vomit" starting
// 0.5s later, each held tilted for 0.5s before its own 0.25s bounce back to rest.
function autoTiltLogo() {
  logoWord.classList.add("auto-tilt");
  setTimeout(() => {
    logoWord.classList.remove("auto-tilt");
  }, 500);

  setTimeout(() => {
    logoVomit.classList.add("auto-tilt");
    setTimeout(() => {
      logoVomit.classList.remove("auto-tilt");
    }, 500);
  }, 500);
}

setInterval(autoTiltLogo, 90000);

// Touch devices have no hover state, so the CSS hover-tilt (scoped to
// `(hover: hover) and (pointer: fine)`) never triggers there. Tapping each word
// replays that same tilt via the shared `.auto-tilt` class instead. Harmless on
// mouse/trackpad too — it just re-confirms the tilt hover already applied.
function tapTiltWord(el) {
  let tapTiltTimeout = null;
  el.addEventListener("click", () => {
    clearTimeout(tapTiltTimeout);
    el.classList.add("auto-tilt");
    tapTiltTimeout = setTimeout(() => {
      el.classList.remove("auto-tilt");
    }, 500);
  });
}

tapTiltWord(logoWord);
tapTiltWord(logoVomit);

// ---- Splash screen ----
// Shown for at least a beat so the "splat" entrance animation reads, and masks the
// transcription model's load time; dismisses as soon as both conditions are met.
let splashDismissed = false;
// True once it's actually safe to reveal the header/list/composer for a returning
// user — distinct from splashDismissed (which flips true the instant the dismiss
// *starts*): applyVomitHereState() can also be triggered independently by, say, a
// renderNotes() from an auth sync landing mid-fade, and gating it on splashDismissed
// alone let a call like that jump the queue and reveal everything immediately,
// defeating the delay below entirely.
let splashHandoffDone = false;
let splashMinTimeElapsed = false;
let splashModelReady = false;

function trySplashDismiss() {
  if (splashDismissed || !splashMinTimeElapsed || !splashModelReady) return;
  splashDismissed = true;
  splashScreen.classList.add("dismissed");

  if (vomitHereActive) {
    // New user, empty list: hand the shared splat/button off from their splash
    // pose directly into "vomit here" right as splash starts fading, rather than
    // waiting — continuous motion reads better here. The header stays hidden
    // either way (.topbar.at-vomit takes over from .topbar.at-splash), so nothing
    // in this branch is left showing through mid-fade.
    topbar.classList.remove("at-splash");
    composer.classList.remove("at-splash");
    splashHandoffDone = true;
    applyVomitHereState(true);
    setTimeout(() => {
      splashScreen.style.display = "none";
    }, 450);
  } else {
    // Returning user with real notes already in the list: there's nothing to
    // animate INTO here, just a header/list/button that are already sitting at
    // rest — revealing them concurrently with splash's own fade-out showed the
    // two double-exposed on top of each other (two "word vomit" logos, ghosted
    // note text bleeding through the mic illustration). Wait for splash to
    // actually finish fading out before revealing anything, so this is a clean
    // sequential cut instead of an overlapping cross-fade.
    setTimeout(() => {
      splashScreen.style.display = "none";
      topbar.classList.remove("at-splash");
      composer.classList.remove("at-splash");
      splashHandoffDone = true;
      applyVomitHereState(false);
    }, 450);
  }
}

setTimeout(() => {
  splashMinTimeElapsed = true;
  trySplashDismiss();
}, 1400);

splashScreen.addEventListener("click", () => {
  splashMinTimeElapsed = true;
  splashModelReady = true;
  trySplashDismiss();
});

// ---- "Vomit here" (matches Figma "2 - Start Voice Note") ----
// Whether the list is currently empty — tracked separately from the DOM classes
// themselves because renderNotes() can compute this before splash has dismissed,
// when it's not yet safe to touch the shared splat/button (see the early return
// below): the desired state is remembered here and applied for real once
// trySplashDismiss() calls this again on its own.
let vomitHereActive = false;

function applyVomitHereState(active) {
  vomitHereActive = active;
  if (!splashHandoffDone) return;

  vomitHereScreen.classList.toggle("hidden", !active);

  // Recording (or transcribing) always wins — it already owns these same classes
  // for its own purposes, and it's the one place a note is guaranteed to get added
  // by the time it's done, which is what will turn vomitHereActive false again.
  if (isRecording || recordBtn.classList.contains("transcribing")) return;

  composer.classList.toggle("at-vomit", active);
  topbar.classList.toggle("at-vomit", active);
  appEl.classList.toggle("backdrop-active", active);
  notesFeedWrap.classList.toggle("backdrop-active", active);
  recordSplat.classList.remove("at-splash", "at-vomit");
  if (active) recordSplat.classList.add("at-vomit");
}

// ---- Type-a-thought composer ----
function openTypeForm() {
  composerLabelSlot.classList.add("typing");
  typeInput.value = "";
  typeInput.focus();
}

function closeTypeForm() {
  composerLabelSlot.classList.remove("typing");
  typeInput.value = "";
}

statusEl.addEventListener("click", openTypeForm);

typeInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeTypeForm();
});

typeInput.addEventListener("blur", () => {
  if (!typeInput.value.trim()) closeTypeForm();
});

// Clicking/tapping the submit button blurs typeInput a beat before its own click
// fires — with an empty field, that blur alone used to trigger the handler above
// and hide the form (display:none) out from under the in-flight click, which
// silently cancels a submit button's pending click/submit entirely. Blocking the
// mousedown from blurring anything in the first place — the standard fix for this
// exact race — keeps focus on the input through the whole click, so the submit
// always actually fires.
typeSubmitBtn.addEventListener("mousedown", (e) => e.preventDefault());

let isSubmittingType = false;

typeForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  // Guards against a fast double-tap firing this handler twice before the first
  // call's await createNote() has resolved, which used to create two notes.
  if (isSubmittingType) return;
  isSubmittingType = true;

  const text = typeInput.value.trim();

  // An explicit submit (vs. just clicking away, which stays a silent no-op — see
  // the blur handler above) means "add something," so an empty submit still gets
  // a note — a random made-up thought, tagged as the "error" variant.
  const note = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: Date.now(),
    transcript: text || randomFakeTranscript(),
    issue: text ? null : "empty_text",
    audioBlob: new Blob([], { type: "audio/webm" }),
  };

  try {
    await createNote(note);
  } finally {
    // In a `finally` so a thrown/rejected save can't leave this stuck `true` and
    // lock out every future submit for the rest of the session.
    isSubmittingType = false;
  }
  closeTypeForm();
  await renderNotes();
});

// ---- "Enable Typing" toggle (matches Figma "8 - Menu" / "7 - List View - Long") ----
// Off by default — the footer shows just the mic button until someone opts into
// the type-a-thought fallback. Kept in localStorage so it survives a reload even
// signed out; synced to Supabase (see syncSettingsOnSignIn below) so a signed-in
// account carries the same choice to every device, the same way notes do.
const TYPING_ENABLED_KEY = "typingEnabled";
const SETTINGS_TABLE = "user_settings";
let typingEnabled = localStorage.getItem(TYPING_ENABLED_KEY) === "true";

// Matches Figma's two menu-item states exactly: label, icon, AND subtitle all
// flip together (not just the label) — "Enable Typing" / keyboard / "Boring, but
// functional I guess" when off, "Disable Typing" / keyboard-off / "Vomiting out
// loud is where it's at" when on.
function renderTypingEnabledState() {
  composer.classList.toggle("typing-disabled", !typingEnabled);
  // Also on .app (not just .composer) so the list's own bottom fade — see
  // .notes-feed's mask-image — can react too: that fade exists to soften the
  // hand-off into the composer's gradient, and with no gradient left to hand off
  // into (typing off), the list should just read flat all the way down instead.
  appEl.classList.toggle("typing-disabled", !typingEnabled);
  toggleTypingLabel.textContent = typingEnabled ? "Disable Typing" : "Enable Typing";
  toggleTypingIcon.src = typingEnabled ? "assets/keyboard-off-icon.svg" : "assets/keyboard-icon.svg";
  toggleTypingSubtitle.textContent = typingEnabled ? "Vomiting out loud is where it's at" : "Boring, but functional I guess";
  // Disabling mid-typing shouldn't leave the input open with no way it was
  // reachable from — drop back to the (now hidden) resting state instead.
  if (!typingEnabled) closeTypeForm();
}
renderTypingEnabledState();

async function setTypingEnabled(enabled) {
  typingEnabled = enabled;
  localStorage.setItem(TYPING_ENABLED_KEY, String(enabled));
  renderTypingEnabledState();
  if (!currentUser) return;
  const { error } = await supabase.from(SETTINGS_TABLE).upsert({ user_id: currentUser.id, typing_enabled: enabled });
  if (error) console.error("Cloud settings sync (typing) failed:", error.message);
}

toggleTypingBtn.addEventListener("click", () => setTypingEnabled(!typingEnabled));

// Runs alongside syncNotesOnSignIn() on every sign-in (including a refresh that
// restores an existing session) — an account's synced setting wins over whatever
// was sitting in this device's own localStorage, same as notes do for deletions.
// A brand-new account has no row yet, so the very first device to sign in seeds
// the cloud with whatever it had locally, rather than silently defaulting to off.
async function syncSettingsOnSignIn() {
  if (!currentUser) return;
  const { data, error } = await supabase
    .from(SETTINGS_TABLE)
    .select("typing_enabled")
    .eq("user_id", currentUser.id)
    .maybeSingle();
  if (error) {
    console.error("Cloud settings sync (fetch) failed:", error.message);
    return;
  }
  if (data) {
    typingEnabled = !!data.typing_enabled;
    localStorage.setItem(TYPING_ENABLED_KEY, String(typingEnabled));
    renderTypingEnabledState();
  } else {
    const { error: seedError } = await supabase
      .from(SETTINGS_TABLE)
      .upsert({ user_id: currentUser.id, typing_enabled: typingEnabled });
    if (seedError) console.error("Cloud settings sync (seed) failed:", seedError.message);
  }
}

// ---- Menu drawer ----
function openMenu() {
  menuDrawer.classList.add("open");
  menuScrim.classList.add("open");
}
function closeMenu() {
  menuDrawer.classList.remove("open");
  menuScrim.classList.remove("open");
}
menuBtn.addEventListener("click", openMenu);
menuScrim.addEventListener("click", closeMenu);
menuDrawer.querySelectorAll(".menu-item").forEach((btn) => btn.addEventListener("click", closeMenu));

// Device labels are only populated once mic permission has actually been granted
// (a browser privacy restriction) — so this only ever shows a real name after the
// first successful recording, or immediately on later visits if that permission
// already persisted. Falls back to a generic label rather than the literal
// "[mic name here]" placeholder text when nothing's available yet.
async function updateMicSettingsSubtitle() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mic = devices.find((d) => d.kind === "audioinput" && d.label);
    micSettingsSubtitle.textContent = mic ? `Using ${mic.label}` : "Using your default microphone";
  } catch (err) {
    micSettingsSubtitle.textContent = "Using your default microphone";
  }
}
if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
  updateMicSettingsSubtitle();
}

// ---- Login screen (passwordless: magic link by email, or Sign in with Apple) ----
// No password and no code to type — signInWithOtp() (despite the name) sends an
// actual clickable link by default; clicking it lands back on this same URL with
// the session already established, and Supabase's client picks that up on its own
// (detectSessionInUrl, on by default) — see the redirect-handling block below and
// the onAuthStateChange listener, which is what actually reacts to it. The same
// call transparently creates the account on its first use, so there's no separate
// "sign up" mode/toggle to maintain either.
let currentUser = null;
let resendCooldownTimer = null;

// Matches Supabase's own default rate limit (one magic-link request per address
// per 60s) — without a visible cooldown, tapping "Resend" again inside that
// window just silently fails.
function startResendCooldown(seconds) {
  clearInterval(resendCooldownTimer);
  let remaining = seconds;
  loginResendBtn.disabled = true;
  loginResendBtn.textContent = `Resend link (${remaining}s)`;
  resendCooldownTimer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(resendCooldownTimer);
      loginResendBtn.disabled = false;
      loginResendBtn.textContent = "Resend link";
      return;
    }
    loginResendBtn.textContent = `Resend link (${remaining}s)`;
  }, 1000);
}

function openLoginScreen() {
  loginEmailForm.reset();
  loginEmailForm.classList.remove("hidden");
  loginCheckEmail.classList.add("hidden");
  loginStatus.classList.add("hidden");
  loginCheckEmailStatus.classList.add("hidden");
  clearInterval(resendCooldownTimer);
  loginScreen.classList.remove("closed");
}

function closeLoginScreen() {
  loginScreen.classList.add("closed");
}

// Reflects the current Supabase session in the menu — signed out shows the entry
// point into sign-up/sign-in, signed in shows who's signed in and swaps the same
// button over to signing out instead.
function renderAccountState() {
  if (currentUser) {
    accountStatus.textContent = `Signed in as ${currentUser.email}`;
    accountBtnLabel.textContent = "Sign Out";
    accountBtnIcon.src = "assets/power-icon.svg";
  } else {
    accountStatus.textContent = "Keep your thoughts across devices";
    accountBtnLabel.textContent = "Create an Account";
    accountBtnIcon.src = "assets/account-icon.svg";
  }
}

createAccountBtn.addEventListener("click", async () => {
  if (currentUser) {
    await supabase.auth.signOut();
    closeMenu();
  } else {
    openLoginScreen();
  }
});

// From the "check your email" panel, back goes back to the email field first
// rather than leaving the screen entirely — only leaves on a second press.
loginBackBtn.addEventListener("click", () => {
  if (!loginCheckEmail.classList.contains("hidden")) {
    loginCheckEmail.classList.add("hidden");
    loginEmailForm.classList.remove("hidden");
    return;
  }
  closeLoginScreen();
});

// The redirect target is this same page (stripped of any query string/hash) —
// clicking the link re-opens the app right where the person left it, with the
// session already applied by the time onAuthStateChange below fires.
function emailRedirectTo() {
  return window.location.origin + window.location.pathname;
}

loginEmailForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = loginEmailInput.value.trim();

  const restingLabel = loginEmailSubmitBtn.textContent;
  loginEmailSubmitBtn.disabled = true;
  loginEmailSubmitBtn.textContent = "Sending…";
  loginStatus.classList.add("hidden");

  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: { emailRedirectTo: emailRedirectTo() },
  });

  loginEmailSubmitBtn.disabled = false;
  loginEmailSubmitBtn.textContent = restingLabel;

  if (error) {
    loginStatus.textContent = error.message;
    loginStatus.classList.remove("hidden");
    return;
  }

  loginSentEmail.textContent = email;
  loginCheckEmailStatus.classList.add("hidden");
  loginEmailForm.classList.add("hidden");
  loginCheckEmail.classList.remove("hidden");
  startResendCooldown(60);
});

loginResendBtn.addEventListener("click", async () => {
  const email = loginSentEmail.textContent;
  loginResendBtn.disabled = true;
  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: { emailRedirectTo: emailRedirectTo() },
  });
  if (error) {
    loginResendBtn.disabled = false;
    loginCheckEmailStatus.textContent = error.message;
    loginCheckEmailStatus.classList.remove("hidden");
    return;
  }
  loginCheckEmailStatus.textContent = "Sent a new link.";
  loginCheckEmailStatus.classList.remove("hidden");
  startResendCooldown(60);
});

// Redirects the whole page to Apple and back — only returns here (with an error,
// synchronously) if the request couldn't even start, e.g. no Apple provider set
// up in Supabase yet.
appleSignInBtn.addEventListener("click", async () => {
  const { error } = await supabase.auth.signInWithOAuth({ provider: "apple" });
  if (error) {
    loginStatus.textContent = error.message;
    loginStatus.classList.remove("hidden");
  }
});

// A clicked magic link that's expired or already been used redirects back here
// with #error=...&error_description=... instead of a session — Supabase's client
// doesn't surface that on its own, so it's picked up here on load and turned into
// a plain-language message rather than a silently blank sign-in attempt.
(function consumeAuthRedirectError() {
  const hash = window.location.hash;
  if (!hash.includes("error=")) return;
  const params = new URLSearchParams(hash.slice(1));
  const description = params.get("error_description");
  history.replaceState(null, "", window.location.pathname + window.location.search);
  if (description) {
    openLoginScreen();
    loginStatus.textContent = description.replace(/\+/g, " ");
    loginStatus.classList.remove("hidden");
  }
})();

// Fires immediately with whatever session Supabase restores from localStorage (or,
// right after a magic-link redirect, parses straight out of the URL) on load, and
// again on every sign-in/sign-out — the single source of truth for currentUser,
// rather than tracking it separately per form action.
supabase.auth.onAuthStateChange((_event, session) => {
  const wasSignedOut = !currentUser;
  currentUser = session ? session.user : null;
  renderAccountState();
  if (currentUser && wasSignedOut) {
    closeLoginScreen();
    syncNotesOnSignIn();
    syncSettingsOnSignIn();
    // Clean the one-time auth token out of the address bar/history after a
    // magic-link round trip rather than leaving it sitting there.
    if (window.location.hash.includes("access_token")) {
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  }
});

// ---- Cloud note sync (Supabase Postgres, RLS-scoped to auth.uid()) ----
// Notes stay local-first in IndexedDB always — the "notes" table only carries the
// text transcript and a couple of small fields needed to render a note, never the
// audio itself, so "audio never leaves this browser" stays true even for a
// signed-in account syncing across devices.
const NOTES_TABLE = "notes";

// Handles both row shapes this table stores: a real note (transcript + issue) and
// a vibe check (vibe_title + vibe_subtitle) — vibe checks sync like any other list
// item now, so whichever device generates one first is the one every other device
// converges on, rather than each device quietly picking its own.
async function pushNoteToCloud(note) {
  if (!currentUser) return;
  const isVibeCheck = note.type === "vibeCheck";
  const payload = {
    id: note.id,
    user_id: currentUser.id,
    created_at: note.createdAt,
    type: isVibeCheck ? "vibeCheck" : "note",
    transcript: isVibeCheck ? null : note.transcript,
    issue: isVibeCheck ? null : note.issue,
    vibe_title: isVibeCheck ? note.title : null,
    vibe_subtitle: isVibeCheck ? note.subtitle : null,
  };
  const { error } = await supabase.from(NOTES_TABLE).upsert(payload);
  if (error) console.error("Cloud note sync (save) failed:", error.message);
}

// A soft delete (set deleted_at) rather than an actual row delete — a hard delete
// leaves no trace for another device to learn from, so a note deleted on one
// device would just look, to every other device, identical to a note it hasn't
// synced down yet, and syncNotesOnSignIn() would re-upload/resurrect it right
// back. The leftover row is what lets a deletion actually propagate.
async function deleteNoteFromCloud(id) {
  if (!currentUser) return;
  const { error } = await supabase
    .from(NOTES_TABLE)
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id);
  if (error) console.error("Cloud note sync (delete) failed:", error.message);
}

// Every place a note gets created or removed goes through these instead of the
// bare IndexedDB helpers, so cloud sync (when signed in) happens automatically
// rather than needing to be remembered at each call site. The local write always
// happens first and unconditionally — a failed or absent cloud sync never blocks
// the note from saving/deleting on this device.
async function createNote(note) {
  await saveNote(note);
  await pushNoteToCloud(note);
  await maybeCreateVibeCheck();
}

async function removeNote(id) {
  await deleteNoteById(id);
  await deleteNoteFromCloud(id);
}

// Runs every time this device transitions into a signed-in state — which, since
// currentUser starts null on every fresh page load and Supabase restores any
// persisted session immediately, includes a plain refresh, not just the first
// sign-in. Reconciles this device's local notes with the account's synced notes:
// anything missing locally gets pulled down, anything local the cloud has truly
// never seen gets pushed up, and — this is the part a pure "fill in the gaps"
// merge can't do — anything tombstoned remotely (deleted on some other device)
// gets removed locally too, instead of silently getting re-uploaded and un-deleted
// the next time this device's own local copy looked "missing" to the cloud.
async function syncNotesOnSignIn() {
  if (!currentUser) return;

  const [localEntries, remoteResult] = await Promise.all([
    getAllNotes(),
    supabase.from(NOTES_TABLE).select("*").eq("user_id", currentUser.id),
  ]);
  if (remoteResult.error) {
    console.error("Cloud note sync (fetch) failed:", remoteResult.error.message);
    return;
  }
  const remoteRows = remoteResult.data;
  // Vibe checks are treated as ordinary list items now (see maybeCreateVibeCheck)
  // — synced up and down just like a real note, so every device converges on
  // whichever one first got pushed to the cloud for a given milestone, instead of
  // each device silently generating its own version.
  const localIds = new Set(localEntries.map((n) => n.id));

  const activeRemote = remoteRows.filter((n) => !n.deleted_at);
  const tombstonedRemote = remoteRows.filter((n) => n.deleted_at);
  // A tombstone still counts as "the cloud has heard of this note" — without
  // this, a note deleted (and soft-deleted remotely) on this same device would
  // look "missing remotely" below and get re-pushed, un-deleting itself.
  const remoteIds = new Set(remoteRows.map((n) => n.id));

  let changed = false;

  for (const row of tombstonedRemote) {
    if (localIds.has(row.id)) {
      await deleteNoteById(row.id);
      changed = true;
    }
  }

  const missingLocally = activeRemote.filter((n) => !localIds.has(n.id));
  await Promise.all(
    missingLocally.map((n) =>
      saveNote(
        n.type === "vibeCheck"
          ? { id: n.id, type: "vibeCheck", createdAt: n.created_at, title: n.vibe_title, subtitle: n.vibe_subtitle }
          : {
              id: n.id,
              createdAt: n.created_at,
              transcript: n.transcript,
              issue: n.issue,
              // Cloud-sourced notes never carry audio (see the comment above) —
              // same empty-blob convention already used for typed/demo notes.
              audioBlob: new Blob([], { type: "audio/webm" }),
            }
      )
    )
  );
  if (missingLocally.length) changed = true;

  const missingRemotely = localEntries.filter((n) => !remoteIds.has(n.id));
  await Promise.all(missingRemotely.map((n) => pushNoteToCloud(n)));
  if (missingRemotely.length) changed = true;

  // Catches up on any vibe-check milestone this device crossed only because of
  // real notes that just arrived via sync, rather than ones it created itself
  // locally — a no-op the vast majority of the time, since the vibe check for
  // that milestone will usually already have synced down as part of this same
  // pass (see the comment on maybeCreateVibeCheck for the full explanation).
  if (missingLocally.length) await maybeCreateVibeCheck();

  if (changed) await renderNotes();
}

// ---- Local Whisper model (runs fully in-browser, audio never leaves the tab) ----
let transcriber = null;

async function loadModel() {
  try {
    transcriber = await pipeline("automatic-speech-recognition", "Xenova/whisper-tiny.en", {
      dtype: "q8",
      progress_callback: (data) => {
        if (data.status === "progress" && typeof data.progress === "number") {
          statusEl.textContent = `Bribing a robot to listen… ${Math.round(data.progress)}%`;
        } else if (data.status === "ready") {
          statusEl.textContent = "Or type it, if you're boring";
          statusEl.disabled = false;
        }
      },
    });
    statusEl.textContent = "Or type it, if you're boring";
    statusEl.disabled = false;
    recordBtn.disabled = false;
  } catch (err) {
    console.error("Failed to load transcription model:", err);
    statusEl.textContent = "The robot bailed. Type instead.";
    // Re-enable both fallbacks even on failure — recording itself doesn't actually
    // depend on `transcriber` (only the onstop handler does, and that already
    // catches a missing/failing transcriber and falls back to a made-up transcript
    // tagged "COULDN'T TRANSCRIBE"). Leaving these disabled here used to mean a
    // failed model load — for any reason, on any device — permanently locked the
    // person out of creating a first note at all, with no way to retry or recover
    // short of reloading.
    statusEl.disabled = false;
    recordBtn.disabled = false;
  }
  splashModelReady = true;
  trySplashDismiss();
}
loadModel();

// ---- Voice waveform (matches Figma "7 - List View - Active") ----
// Scrolls left continuously and reacts to real voice volume via an AnalyserNode fed
// by the same live mic stream MediaRecorder is using. In fake-recording mode (no
// real stream), it plays a gentle randomized bounce instead so the demo experience
// still feels alive.
//
// Each bar's on-screen position is computed directly from "how long ago was this
// sample captured" (now - sample.time) times a constant scroll speed — not from an
// incrementing/decrementing offset variable. That first version drifted wildly on
// at least one browser/environment where rAF fired at a much higher effective rate
// than expected, and a per-frame accumulator has no way to self-correct once it
// drifts. Deriving position fresh from timestamps every frame can't drift: it's a
// pure function of (now, sample.time), so any frame-rate weirdness just means more
// or fewer redraws of the same correct positions, never a wrong position.
const waveformCtx = waveformCanvas.getContext("2d");
// Matches Figma "3 - Record Note"'s waveform image: thick, heavily rounded bars
// (near-silent samples render as plain circles, since min height == bar width).
const WAVE_BAR_WIDTH = 12;
const WAVE_BAR_GAP = 8;
const WAVE_SPACING = WAVE_BAR_WIDTH + WAVE_BAR_GAP;
const WAVE_SAMPLE_INTERVAL = 70; // ms between new bars
const WAVE_SCROLL_SPEED = WAVE_SPACING / WAVE_SAMPLE_INTERVAL; // px per ms
const WAVE_MAX_BAR_HEIGHT_RATIO = 0.85;
const WAVE_MIN_BAR_HEIGHT = 12;

let waveformSamples = []; // { value: 0..1, time: DOMHighResTimeStamp }
let waveformLastSampleTime = 0;
let waveformRafId = null;
let waveformFakeMode = false;
let waveformAudioCtx = null;
let waveformSource = null;
let waveformAnalyser = null;
let waveformAnalyserData = null;

function resizeWaveformCanvas() {
  const rect = waveformCanvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  waveformCanvas.width = Math.max(1, Math.round(rect.width * dpr));
  waveformCanvas.height = Math.max(1, Math.round(rect.height * dpr));
  waveformCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

// Roughly 0..1 "how loud right now" from the live mic signal.
function sampleVolume() {
  if (waveformFakeMode) {
    return Math.random() * 0.55 + Math.random() * 0.35;
  }
  if (!waveformAnalyser || !waveformAnalyserData) return 0;
  waveformAnalyser.getByteTimeDomainData(waveformAnalyserData);
  let sumSquares = 0;
  for (let i = 0; i < waveformAnalyserData.length; i++) {
    const v = (waveformAnalyserData[i] - 128) / 128;
    sumSquares += v * v;
  }
  return Math.min(1, Math.sqrt(sumSquares / waveformAnalyserData.length) * 4);
}

function drawRoundedBar(x, y, w, h, r) {
  waveformCtx.beginPath();
  waveformCtx.moveTo(x, y + r);
  waveformCtx.arcTo(x, y, x + w, y, r);
  waveformCtx.arcTo(x + w, y, x + w, y + h, r);
  waveformCtx.arcTo(x + w, y + h, x, y + h, r);
  waveformCtx.arcTo(x, y + h, x, y, r);
  waveformCtx.closePath();
  waveformCtx.fill();
}

function drawWaveform(now) {
  const rect = waveformCanvas.getBoundingClientRect();
  const w = rect.width;
  const h = rect.height;
  waveformCtx.clearRect(0, 0, w, h);
  waveformCtx.fillStyle = "#000000";

  const maxBarHeight = h * WAVE_MAX_BAR_HEIGHT_RATIO;

  for (const sample of waveformSamples) {
    const age = now - sample.time;
    const x = w - WAVE_BAR_WIDTH - age * WAVE_SCROLL_SPEED;
    if (x + WAVE_BAR_WIDTH < 0 || x > w) continue;
    const barHeight = Math.max(WAVE_MIN_BAR_HEIGHT, sample.value * maxBarHeight);
    const y = (h - barHeight) / 2;
    drawRoundedBar(x, y, WAVE_BAR_WIDTH, barHeight, WAVE_BAR_WIDTH / 2);
  }
}

function waveformFrame(now) {
  if (now - waveformLastSampleTime >= WAVE_SAMPLE_INTERVAL) {
    waveformLastSampleTime = now;
    waveformSamples.push({ value: sampleVolume(), time: now });

    // Drop samples that have scrolled fully off the left edge — cheap bound so the
    // array doesn't grow for the whole life of a long recording.
    const rect = waveformCanvas.getBoundingClientRect();
    const maxAge = rect.width / WAVE_SCROLL_SPEED + WAVE_SAMPLE_INTERVAL * 2;
    while (waveformSamples.length && now - waveformSamples[0].time > maxAge) {
      waveformSamples.shift();
    }
  }

  drawWaveform(now);
  waveformRafId = requestAnimationFrame(waveformFrame);
}

function startWaveform(fake) {
  waveformFakeMode = fake;
  waveformSamples = [];
  waveformLastSampleTime = 0;
  resizeWaveformCanvas();

  if (!fake && currentStream) {
    try {
      waveformAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
      waveformSource = waveformAudioCtx.createMediaStreamSource(currentStream);
      waveformAnalyser = waveformAudioCtx.createAnalyser();
      waveformAnalyser.fftSize = 256;
      waveformAnalyserData = new Uint8Array(waveformAnalyser.fftSize);
      waveformSource.connect(waveformAnalyser);
    } catch (err) {
      console.error("Waveform analyser setup failed:", err);
      waveformAnalyser = null;
    }
  }

  waveformCanvas.classList.add("active");
  if (waveformRafId) cancelAnimationFrame(waveformRafId);
  waveformRafId = requestAnimationFrame(waveformFrame);
}

function stopWaveform() {
  waveformCanvas.classList.remove("active");
  if (waveformRafId) cancelAnimationFrame(waveformRafId);
  waveformRafId = null;

  if (waveformSource) {
    try {
      waveformSource.disconnect();
    } catch (err) {
      // already disconnected — nothing to do
    }
    waveformSource = null;
  }
  waveformAnalyser = null;
  waveformAnalyserData = null;
  if (waveformAudioCtx) {
    waveformAudioCtx.close().catch(() => {});
    waveformAudioCtx = null;
  }
}

// ---- Recording state ----
let isRecording = false;
let isFakeRecording = false;
let mediaRecorder = null;
let audioChunks = [];
let currentStream = null;
let recorderMimeType = "";

// Chrome/Firefox record WebM/Opus; Safari (desktop and iOS) doesn't support WebM at
// all and only records MP4/AAC. Passing an unsupported mimeType — or letting the
// mismatch happen implicitly by hardcoding one later — is what breaks recording on
// iPhones, so the actual supported type has to be negotiated up front and reused.
const RECORDER_MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
];

function pickRecorderMimeType() {
  if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) return "";
  return RECORDER_MIME_CANDIDATES.find((type) => MediaRecorder.isTypeSupported(type)) || "";
}

// Used when mic access is unavailable/denied, so the record button and note list
// are still demoable without a real microphone. Tagged "DEMO NOTE" at render time
// (see noteTag) rather than embedding that label in the sentence itself.
const FAKE_TRANSCRIPTS = [
  "Why do we park in driveways and drive on parkways.",
  "Pitch: a cereal that's just tiny spoons.",
  "Time is just a suggestion the sun is very committed to.",
  "Somewhere, a vending machine is judging someone right now.",
  "Horror movie idea: the WiFi just... stops.",
  "Nothing means anything, but pizza is still good.",
  "What if clouds are just the sky doodling.",
  "This is basically Twitter, except no one's watching.",
  "We're all just guessing. Some of us louder than others.",
  "Is a hot dog a sandwich or a personal problem.",
  "Definitely don't post this one on Instagram.",
  "Every choice is a tiny funeral for the other choices.",
  "Do fish get thirsty. Genuinely need to know.",
  "If a tree falls and no one's there, does it still owe rent.",
];

// Shared by every non-"default" list item (demo, inaudible, blank audio, failed) —
// the Figma "error" variant always shows some made-up thought in the body text,
// with the real category called out separately in the tag below it.
function randomFakeTranscript() {
  return FAKE_TRANSCRIPTS[Math.floor(Math.random() * FAKE_TRANSCRIPTS.length)];
}

// A short buzz on every press — Safari on iOS has never implemented the Vibration
// API (there's no web-visible substitute for Apple's own haptics there), so this is
// a no-op on iPhone/iPad and only actually felt on Android/desktop Chrome-family
// browsers that support it.
function buzz(ms) {
  if (navigator.vibrate) navigator.vibrate(ms);
}

recordBtn.addEventListener("click", () => {
  buzz(15);
  if (isRecording) {
    stopRecording();
  } else {
    startRecording();
  }
});

async function startRecording() {
  // Apply the pressed state immediately, before any async mic work, so the button
  // reacts the instant it's touched instead of waiting on getUserMedia to resolve
  // (which on iOS in particular can take a perceptible beat).
  isRecording = true;
  recordBtn.classList.add("recording");
  recordBtn.setAttribute("aria-label", "Stop recording");
  statusEl.disabled = true;
  notesFeedWrap.classList.add("recording");
  // Recording wins over "vomit here" if that's where this press came from — same
  // button, same splat, just gliding from one pose/position to the next rather
  // than swapping to a different element (see .composer.at-vomit / .recording and
  // .record-splat.at-vomit / .active, which all share one transition).
  composer.classList.remove("at-vomit");
  composer.classList.add("recording");
  topbar.classList.remove("at-vomit");
  topbar.classList.add("recording");
  recordSplat.classList.remove("at-splash", "at-vomit");
  recordSplat.classList.add("active");
  appEl.classList.add("recording");
  vomitHereScreen.classList.add("hidden");

  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new DOMException("getUserMedia is not available in this context", "NotSupportedError");
    }
    currentStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    updateMicSettingsSubtitle();
  } catch (err) {
    console.error("getUserMedia failed:", err && err.name, err && err.message);
    enterFakeRecordingMode(err);
    return;
  }

  audioChunks = [];
  recorderMimeType = pickRecorderMimeType();

  try {
    mediaRecorder = recorderMimeType
      ? new MediaRecorder(currentStream, { mimeType: recorderMimeType })
      : new MediaRecorder(currentStream);
  } catch (err) {
    console.error("MediaRecorder unavailable:", err);
    currentStream.getTracks().forEach((t) => t.stop());
    enterFakeRecordingMode();
    return;
  }

  mediaRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) audioChunks.push(e.data);
  };

  try {
    mediaRecorder.start();
  } catch (err) {
    console.error("Failed to start recording:", err);
    currentStream.getTracks().forEach((t) => t.stop());
    enterFakeRecordingMode();
    return;
  }

  startWaveform(false);
}

// Mic access is unavailable (denied, blocked, or no device) — the button is already
// visually pressed at this point, so just switch into demo mode and update the label.
function enterFakeRecordingMode(err) {
  isFakeRecording = true;
  const reason = err && err.name ? ` (${err.name})` : "";
  statusEl.textContent = `No mic, no problem. We'll make something up.${reason}`;
  startWaveform(true);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Matches Figma "4 - Spinner Start" / "5 - Spinner Middle": the stop button and
// waveform are already gone by this point (see stopRecording/stopWaveform) — the
// backdrop splat takes over as the loading indicator instead, shrinking down to a
// small centered blob while the recording is transcribed.
function enterTranscribingPhase() {
  recordBtn.disabled = true;
  recordBtn.classList.add("transcribing");
  recordSplat.classList.add("spinning");
}

// Matches Figma "6 - Spinner End": the splat swells out to fully cover the screen
// and sit there a beat, acting as the new background — everything else snaps back
// to its resting state while completely hidden underneath it — before fading and
// shrinking away to reveal the (already-reset) list, like a curtain lifting.
async function exitTranscribingPhase() {
  recordSplat.classList.remove("spinning");
  recordSplat.classList.add("expanding");
  await wait(600);

  notesFeedWrap.classList.remove("recording");
  composer.classList.remove("recording");
  topbar.classList.remove("recording");
  appEl.classList.remove("recording");
  recordBtn.classList.remove("transcribing");
  recordBtn.disabled = false;
  statusEl.textContent = "Or type it, if you're boring";
  statusEl.disabled = false;

  // A brief beat so the reverted layout above has actually painted before the
  // splat starts fading — otherwise the fade and the layout snap could land on the
  // same frame and read as a flicker instead of a clean reveal. A plain timeout
  // (not requestAnimationFrame) on purpose: rAF callbacks can be suspended
  // indefinitely in a backgrounded/hidden tab, which would leave the splat frozen
  // mid-expansion, covering the whole screen, until the tab regains focus.
  await wait(30);
  recordSplat.classList.remove("active", "expanding");
}

async function stopRecording() {
  isRecording = false;
  recordBtn.classList.remove("recording");
  recordBtn.setAttribute("aria-label", "Start recording");
  stopWaveform();

  if (isFakeRecording) {
    isFakeRecording = false;
    finishFakeRecording();
    return;
  }

  // Matches Figma "4 - Spinner Start" ("sound waves and stop button disappear
  // once recording stops, THEN the slime contracts to form a loading
  // spinner") — a beat for the waveform/button's own quick fade to actually
  // read before the splat's much slower contraction starts, rather than both
  // firing on the same frame.
  await wait(250);
  enterTranscribingPhase();

  mediaRecorder.onstop = async () => {
    const audioBlob = new Blob(audioChunks, { type: mediaRecorder.mimeType || recorderMimeType || "audio/webm" });
    currentStream.getTracks().forEach((t) => t.stop());

    let transcript = "";
    let issue = null;

    // A blob this small is essentially just a container header — e.g. the button
    // was tapped and released almost instantly. Skip transcription entirely rather
    // than feeding Whisper silence and getting a confusing "inaudible" result.
    if (audioBlob.size < 200) {
      issue = "blank";
    } else {
      try {
        const pcm = await blobToMonoPCM16k(audioBlob);
        if (rmsEnergy(pcm) < SILENCE_RMS_THRESHOLD) {
          // Quiet enough that there's essentially nothing to transcribe — skip
          // Whisper entirely rather than risk it hallucinating a plausible-looking
          // phrase out of near-silence.
          issue = "inaudible";
        } else {
          const result = await transcriber(pcm, { return_timestamps: "word" });
          const plainText = (result.text || "").trim();
          // Word-level timestamps are what let stylizeTranscript add pauses ("...")
          // and shout emphasized words in CAPS (see transcript-style.js) — if that
          // ever comes back empty (e.g. an unusual clip Whisper can't align), the
          // plain transcript is still a perfectly good result on its own.
          transcript = (await stylizeTranscript(result.chunks, pcm)) || plainText;
          if (!transcript) issue = "inaudible";
        }
      } catch (err) {
        console.error("Transcription failed:", err);
        issue = "failed";
      }
    }

    // "error" variant (anything but a real transcription) always shows made-up
    // filler text in the body — the tag below is what tells the real story.
    if (issue) transcript = randomFakeTranscript();

    const note = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
      transcript,
      issue,
      audioBlob,
    };

    await createNote(note);
    await exitTranscribingPhase();
    await renderNotes();
  };

  mediaRecorder.stop();
}

async function finishFakeRecording() {
  await wait(250);
  enterTranscribingPhase();
  await wait(500);

  const note = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: Date.now(),
    transcript: randomFakeTranscript(),
    issue: "demo",
    audioBlob: new Blob([], { type: "audio/webm" }),
  };

  await createNote(note);
  await exitTranscribingPhase();
  await renderNotes();
}

// Decode + downmix + resample recorded audio to mono 16kHz Float32 PCM, which is what Whisper expects.
async function blobToMonoPCM16k(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  // iOS Safari creates AudioContexts in a "suspended" state until explicitly resumed.
  if (audioCtx.state === "suspended") {
    await audioCtx.resume();
  }
  const decoded = await audioCtx.decodeAudioData(arrayBuffer);
  audioCtx.close();

  const targetRate = 16000;
  const length = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const offlineCtx = new OfflineAudioContext(1, length, targetRate);
  const source = offlineCtx.createBufferSource();
  source.buffer = decoded;
  source.connect(offlineCtx.destination);
  source.start(0);
  const rendered = await offlineCtx.startRendering();
  return rendered.getChannelData(0);
}

// Root-mean-square energy of the PCM signal — used to catch silent/near-silent
// recordings directly from the audio itself. Whisper (even whisper-tiny.en) very
// commonly hallucinates a short phrase like "you" or "thank you" on true silence
// instead of returning empty text, so checking transcript emptiness alone lets
// those slip through as if they were normal, successful transcriptions.
function rmsEnergy(float32Array) {
  let sumSquares = 0;
  for (let i = 0; i < float32Array.length; i++) {
    sumSquares += float32Array[i] * float32Array[i];
  }
  return Math.sqrt(sumSquares / float32Array.length);
}

const SILENCE_RMS_THRESHOLD = 0.01;

// ---- Rendering ----
// Matches the Figma "list item" component's two variants: "default" (a real
// transcription — note.issue is unset) just shows the transcript as-is. "error"
// (demo, inaudible, blank audio, failed — anything else) always has made-up filler
// text already baked into note.transcript at creation time (see randomFakeTranscript),
// so this is really just a safety-net fallback for stale pre-this-change notes.
function noteDisplayText(note) {
  return note.transcript || "Said nothing. Loud, honestly.";
}

// The Figma component's "error" variant tag. "MUSIC" is defined here for when it's
// ever set, but nothing currently detects music vs. speech — Whisper doesn't
// reliably distinguish the two, so it's not auto-applied anywhere yet.
function noteTag(note) {
  if (note.issue === "demo") return "NO MIC";
  if (note.issue === "blank") return "BLANK AUDIO";
  if (note.issue === "music") return "MUSIC";
  if (note.issue === "inaudible") return "INAUDIBLE";
  if (note.issue === "failed") return "COULDN'T TRANSCRIBE";
  if (note.issue === "empty_text") return "EMPTY";
  return null;
}

// Hover text for each tag above — what went wrong, and the one thing to try
// differently next time. Kept under 100 characters so it reads as a tip, not a wall.
// Only one tag tooltip can be open (tapped) at a time on touch devices — opening a
// new one, or tapping anywhere else on the page, closes whichever one was open.
let openTagTooltip = null;
function closeOpenTagTooltip() {
  if (openTagTooltip) {
    openTagTooltip.classList.remove("tooltip-open");
    openTagTooltip = null;
  }
}
document.addEventListener("click", () => closeOpenTagTooltip());

function noteTagTooltip(note) {
  if (note.issue === "demo") return "Mic access was blocked, so this one's made up. Check your browser's mic permissions.";
  if (note.issue === "blank") return "Recording was too short to capture anything. Hold the button down a little longer.";
  if (note.issue === "music") return "Sounded like music, not speech. Try again without background music playing.";
  if (note.issue === "inaudible") return "Too quiet to transcribe. Speak closer to the mic, somewhere less noisy.";
  if (note.issue === "failed") return "Transcription failed unexpectedly. Try recording again in a quieter spot.";
  if (note.issue === "empty_text") return "Submitted with no text typed. Type an actual thought next time to skip this tag.";
  return "";
}

// ---- "Vibe Check" list item (matches Figma "list item, vibe check") ----
// Inserted every 10 real notes (see renderNotes()) — a lightweight read on the mood
// of the 10 notes just above it, picked from a curated pool rather than run through
// a real model: this app has no server and no LLM wired in (Whisper only does
// speech-to-text), and keeping it that way is the whole point of "audio never
// leaves this browser." A few keyword buckets stand in for actually reading tone.
const VIBE_KEYWORDS = {
  existential: ["why", "meaning", "nothing", "universe", "guess", "choice", "suggestion", "funeral", "thirsty"],
  chaotic: ["horror", "wifi", "vending", "stops", "unhinged"],
  mundane: ["eggs", "dentist", "plant", "buy", "call", "water"],
  whimsical: ["cloud", "cereal", "hot dog", "spoon", "doodling", "pun"],
};

const VIBE_CHECKS = {
  existential: [
    { title: ["existential", "dread"], subtitle: "Time for a chat with your therapist." },
    { title: ["deep", "thoughts", "only"], subtitle: "Giving 3am-podcast-guest energy." },
    { title: ["main", "character", "spiral"], subtitle: "Very award-speech of you, honestly." },
  ],
  chaotic: [
    { title: ["unhinged", "arc"], subtitle: "Certified viral-trend chaos. We're obsessed." },
    { title: ["feral", "hours"], subtitle: "Somewhere a golden retriever is doing the exact same thing." },
    { title: ["chaos", "gremlin"], subtitle: "Never stop. We mean that." },
  ],
  mundane: [
    { title: ["adulting", "hard"], subtitle: "Certified errand-running main character." },
    { title: ["chore", "core"], subtitle: "Gold medal in Tuesday, honestly." },
    { title: ["very", "responsible"], subtitle: "Living your best organized-life era." },
  ],
  whimsical: [
    { title: ["you", "go", "gurrrrrl"], subtitle: "So you saw Hilary Duff too, huh?" },
    { title: ["snack", "brain"], subtitle: "Giving Sunday-morning-cartoon energy." },
    { title: ["silly", "little", "guy"], subtitle: "We'd follow you into any gift shop." },
  ],
  quiet: [
    { title: ["radio", "silence"], subtitle: "The mic's shy today. Honestly, mood." },
    { title: ["resting", "era"], subtitle: "Doing nothing like it's an Olympic event." },
  ],
};

// The fallback path — used only when fetchAiVibeCheck() (below) can't reach
// Claude for a real, tone-read caption. A crude keyword-bucket match off a fixed
// pool of pre-written pairs, so a vibe check still always appears even offline
// or if the AI request fails: mostly-silent/error notes win outright (there's no
// real tone to read there), otherwise the bucket with the most keyword hits
// across their transcripts wins, falling back to "existential" (this app's whole
// default personality) when nothing matches.
function pickVibeCheck(chunk) {
  const quietCount = chunk.filter((n) => n.issue === "inaudible" || n.issue === "blank" || n.issue === "empty_text").length;
  let bucket = "existential";

  if (quietCount >= 5) {
    bucket = "quiet";
  } else {
    const text = chunk.map((n) => (n.transcript || "").toLowerCase()).join(" ");
    let bestScore = 0;
    for (const [name, words] of Object.entries(VIBE_KEYWORDS)) {
      const score = words.reduce((sum, word) => sum + (text.includes(word) ? 1 : 0), 0);
      if (score > bestScore) {
        bestScore = score;
        bucket = name;
      }
    }
  }

  const pool = VIBE_CHECKS[bucket];
  return pool[Math.floor(Math.random() * pool.length)];
}

// The real thing — sends this run's actual transcripts to Claude (see
// api/vibe-check.js) to write a title/subtitle that's actually read the notes,
// rather than picking one of a handful of pre-written pairs off a keyword match.
// Off-device by necessity (Whisper only transcribes, it can't write copy), and
// never a hard dependency: returns null on any failure — offline, a slow
// network, no API key configured yet, a malformed response — so the caller can
// fall back to pickVibeCheck() and a vibe check still always appears.
async function fetchAiVibeCheck(chunk) {
  try {
    const res = await fetch("/api/vibe-check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transcripts: chunk.map((n) => n.transcript) }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data.title) || !data.title.length || typeof data.subtitle !== "string" || !data.subtitle) {
      return null;
    }
    return { title: data.title, subtitle: data.subtitle };
  } catch {
    return null;
  }
}

// Called after every note is created (see createNote()) AND after cloud sync pulls
// down new notes (see syncNotesOnSignIn()) — a vibe check is generated and
// PERSISTED the moment a run of 10 real notes since the last one closes out,
// storing its title/subtitle as-is rather than recomputing them on every render,
// so once placed it's never touched again — and, now that it's pushed to the
// cloud (not called through createNote() here, to avoid createNote -> this ->
// createNote... recursion) exactly like a real note, every other signed-in
// device converges on this same one rather than each device generating its own
// competing version.
//
// Walks the actual chronological sequence of every entry (real notes AND
// existing vibe checks together) rather than comparing counts (real notes so
// far vs. vibe checks so far) — a previous version did the latter, and it had a
// real bug: if a vibe check ever got created outside its expected turn (e.g. two
// calls to this function racing each other before either had saved, both seeing
// "0 vibe checks yet" and both creating one — createNote() and the sync path
// below can genuinely run close together) or one was deleted, the two counts
// permanently drift out of sync, and the milestone math silently stops
// triggering for good — no error, it just quietly never fires again, which is
// exactly what got reported (11 real notes since the last vibe check, none
// showed up). Walking the real sequence instead has nothing to drift: it just
// looks for an actual run of 10 real notes with no vibe check already sitting
// right after them, wherever that happens to be, so it's correct regardless of
// whatever produced the history it's looking at. This also still catches up on
// every missing gap in one pass, not just the most recent one — a device that
// only ever *receives* notes via sync would otherwise never independently
// notice it just crossed a run of 10, and could need to catch up on several at
// once the first time it syncs in a whole backlog.
async function maybeCreateVibeCheck() {
  const allEntries = await getAllNotes();
  const chronological = [...allEntries].sort((a, b) => a.createdAt - b.createdAt);

  let sinceLastVibeCheck = [];
  for (const entry of chronological) {
    if (entry.type === "vibeCheck") {
      sinceLastVibeCheck = [];
      continue;
    }
    sinceLastVibeCheck.push(entry);
    if (sinceLastVibeCheck.length < 10) continue;

    // Newest-first, matching what pickVibeCheck (and the old chunk-slicing
    // version of this function) already expects.
    const chunk = [...sinceLastVibeCheck].reverse();
    const vibe = (await fetchAiVibeCheck(chunk)) || pickVibeCheck(chunk);
    const vibeNote = {
      id: `vibe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type: "vibeCheck",
      // Just newer than this run's own newest note — sorts directly above it
      // without reaching up into whatever comes after.
      createdAt: chunk[0].createdAt + 1,
      title: vibe.title,
      subtitle: vibe.subtitle,
    };
    await saveNote(vibeNote);
    await pushNoteToCloud(vibeNote);
    sinceLastVibeCheck = [];
  }
}

// Same .note-swipe-wrap / .note-swipe-bg / .note-delete structure a real note
// uses (see the main loop in renderNotes()), so a vibe check gets swipe-to-delete
// (touch) and hover-to-delete (mouse/trackpad) for free from the exact same CSS
// and attachSwipeToDelete() mechanic, rather than a separate one-off built for it.
function renderVibeCheckItem(vibe, onDelete) {
  const li = document.createElement("li");
  li.className = "note-swipe-wrap";

  const swipeBg = document.createElement("div");
  swipeBg.className = "note-swipe-bg";
  const swipeTrashBtn = document.createElement("button");
  swipeTrashBtn.className = "swipe-trash-btn";
  swipeTrashBtn.setAttribute("aria-label", "Delete vibe check");
  const swipeTrashIcon = document.createElement("img");
  swipeTrashIcon.src = "assets/trash-icon.svg";
  swipeTrashIcon.alt = "";
  swipeTrashBtn.appendChild(swipeTrashIcon);
  swipeTrashBtn.addEventListener("click", onDelete);
  swipeBg.appendChild(swipeTrashBtn);

  const content = document.createElement("div");
  content.className = "vibe-check-item";

  const delBtn = document.createElement("button");
  delBtn.className = "note-delete";
  delBtn.setAttribute("aria-label", "Delete vibe check");
  const delIcon = document.createElement("img");
  delIcon.src = "assets/trash-icon.svg";
  delIcon.alt = "";
  delBtn.appendChild(delIcon);
  delBtn.addEventListener("click", onDelete);

  const label = document.createElement("p");
  label.className = "vibe-check-label";
  label.textContent = "✨ Vibe Check ✨";

  const title = document.createElement("div");
  title.className = "vibe-check-title";
  for (const word of vibe.title) {
    const span = document.createElement("span");
    span.textContent = word;
    // A small random resting tilt per word, same idea as the "word vomit"/"vomit
    // here" headings elsewhere in the app — but generated rather than hand-tuned,
    // since the title's word count varies from one vibe check to the next. Purely
    // a cosmetic render-time flourish, not part of the synced content itself, so
    // it's fine (expected, even) for this to come out slightly different on each
    // device/each render. Set as CSS custom properties (not a direct inline
    // transform) so the hover/auto-tilt rules in style.css can actually override
    // it — an inline `transform` would out-specificity any stylesheet rule.
    const restDeg = Math.random() * 16 - 8;
    span.style.setProperty("--tilt", `${restDeg.toFixed(1)}deg`);
    span.style.setProperty("--tilt-hover", `${(restDeg * 2.5).toFixed(1)}deg`);
    tapTiltWord(span);
    title.appendChild(span);
  }

  const subtitle = document.createElement("p");
  subtitle.className = "vibe-check-subtitle";
  subtitle.textContent = vibe.subtitle;

  content.appendChild(delBtn);
  content.appendChild(label);
  content.appendChild(title);
  content.appendChild(subtitle);
  attachSwipeToDelete(content, swipeBg);

  li.appendChild(swipeBg);
  li.appendChild(content);
  return li;
}

function formatTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (sameDay) return `Today, ${time}`;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

// Swipe-left-to-reveal-trash gesture for touch devices. Mouse/trackpad devices get a
// persistent trash icon instead (see the `(hover: hover) and (pointer: fine)` CSS rule).
//
// swipeBgEl starts hidden (see .note-swipe-bg's `opacity: 0` base rule) and is only
// revealed for the duration of an actual horizontal drag (plus however long the row
// stays swiped open afterward). A real note's own opaque .note-bubble background used
// to be what hid this layer, which happened to work — but a vibe check has no card
// background of its own (see .vibe-check-item), so the red bg + trash icon showed
// through it permanently, on every render, instead of only while swiping.
function attachSwipeToDelete(bubbleEl, swipeBgEl) {
  const REVEAL = 88; // px, matches --swipe-reveal
  let startX = 0;
  let startY = 0;
  let baseX = 0;
  let currentX = 0;
  let dragging = false;
  let axis = null;

  bubbleEl.addEventListener(
    "touchstart",
    (e) => {
      const t = e.touches[0];
      startX = t.clientX;
      startY = t.clientY;
      dragging = true;
      axis = null;
    },
    { passive: true }
  );

  bubbleEl.addEventListener(
    "touchmove",
    (e) => {
      if (!dragging) return;
      const t = e.touches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (axis === null && (Math.abs(dx) > 6 || Math.abs(dy) > 6)) {
        axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
        if (axis === "x") {
          // Only promote this bubble to its own GPU layer for the duration of an
          // actual horizontal drag (see the .note-bubble CSS comment for why this
          // isn't just left on permanently).
          bubbleEl.style.willChange = "transform";
          bubbleEl.style.transition = "none";
          swipeBgEl.classList.add("revealed");
        }
      }
      if (axis !== "x") return;
      // Once the swipe is locked to horizontal, block the page's native vertical
      // scroll so the gesture doesn't fight with scrolling the list underneath it.
      e.preventDefault();
      currentX = Math.min(0, Math.max(baseX + dx, -REVEAL));
      bubbleEl.style.transform = `translateX(${currentX}px)`;
    },
    { passive: false }
  );

  function endDrag() {
    if (!dragging) return;
    dragging = false;
    bubbleEl.style.transition = "";
    if (axis === "x") {
      baseX = currentX <= -REVEAL / 2 ? -REVEAL : 0;
      bubbleEl.style.transform = baseX ? `translateX(${baseX}px)` : "";
      if (baseX === 0) swipeBgEl.classList.remove("revealed");
    }
    bubbleEl.style.willChange = "";
  }
  bubbleEl.addEventListener("touchend", endDrag);
  bubbleEl.addEventListener("touchcancel", endDrag);
}

// Pull-to-refresh for touch devices — only engages when the list is already scrolled
// to the top. "Refresh" just re-reads notes from IndexedDB and re-renders; there's no
// server to sync with, so this is really a manual "did anything change" re-render.
function attachPullToRefresh(feedEl, indicatorEl, spinnerEl, onRefresh) {
  const THRESHOLD = 60;
  const MAX_PULL = 90;
  let startY = 0;
  let pulling = false;
  let pulled = 0;
  let refreshing = false;

  feedEl.addEventListener(
    "touchstart",
    (e) => {
      if (refreshing) return;
      pulling = feedEl.scrollTop === 0;
      startY = e.touches[0].clientY;
      pulled = 0;
      feedEl.style.transition = "none";
      indicatorEl.style.transition = "none";
    },
    { passive: true }
  );

  feedEl.addEventListener(
    "touchmove",
    (e) => {
      if (!pulling || refreshing) return;
      const dy = e.touches[0].clientY - startY;
      if (dy <= 0 || feedEl.scrollTop > 0) {
        pulled = 0;
        feedEl.style.transform = "";
        indicatorEl.style.opacity = "0";
        indicatorEl.style.transform = "translateY(-90px)";
        return;
      }
      e.preventDefault();
      pulled = Math.min(dy * 0.5, MAX_PULL);
      feedEl.style.transform = `translateY(${pulled}px)`;
      const progress = Math.min(pulled / THRESHOLD, 1);
      indicatorEl.style.opacity = String(progress);
      indicatorEl.style.transform = `translateY(${-90 + pulled}px)`;
      spinnerEl.style.transform = `translateX(-50%) rotate(${progress * 360}deg)`;
    },
    { passive: false }
  );

  function endDrag() {
    if (!pulling) return;
    pulling = false;
    feedEl.style.transition = "";
    indicatorEl.style.transition = "";

    if (pulled >= THRESHOLD) {
      refreshing = true;
      feedEl.style.transform = "translateY(50px)";
      indicatorEl.style.opacity = "1";
      indicatorEl.style.transform = "translateY(0px)";
      indicatorEl.classList.add("refreshing");
      spinnerEl.style.transform = "";

      Promise.all([onRefresh(), new Promise((r) => setTimeout(r, 500))]).then(() => {
        feedEl.style.transform = "";
        indicatorEl.style.opacity = "0";
        indicatorEl.style.transform = "translateY(-90px)";
        indicatorEl.classList.remove("refreshing");
        refreshing = false;
      });
    } else {
      feedEl.style.transform = "";
      indicatorEl.style.opacity = "0";
      indicatorEl.style.transform = "translateY(-90px)";
    }
    pulled = 0;
  }

  feedEl.addEventListener("touchend", endDrag);
  feedEl.addEventListener("touchcancel", endDrag);
}

// Force Refresh appends ?forceVomit=1 right before reloading (see restartBtn's
// handler) — applied at most once per page load, tracked here rather than by
// stripping the URL param immediately. Force Refresh's own fresh service worker
// taking over can fire the controllerchange listener above and trigger ONE MORE
// automatic reload right on the heels of this one — stripping the param straight
// away meant that second reload landed on the plain URL and silently undid this
// before it was ever visible.
let forceVomitConsumed = false;

async function renderNotes() {
  const notes = await getAllNotes();
  notesList.innerHTML = "";

  const realNoteCount = notes.filter((n) => n.type !== "vibeCheck").length;

  const forceVomit = !forceVomitConsumed && new URL(window.location.href).searchParams.get("forceVomit") === "1";
  if (forceVomit) {
    forceVomitConsumed = true;
    // Tidy the URL well after any such follow-up reload would have already
    // happened, rather than immediately.
    setTimeout(() => {
      const url = new URL(window.location.href);
      url.searchParams.delete("forceVomit");
      history.replaceState(null, "", url.toString());
    }, 4000);
  }
  applyVomitHereState(forceVomit || realNoteCount === 0);

  // notes is a single reverse-chronological list of real notes AND vibe checks
  // together (see getAllNotes/saveNote) — a vibe check is just a permanent entry
  // with its own createdAt, generated once by maybeCreateVibeCheck() and never
  // recomputed, so it naturally sorts into place and gets pushed down the list by
  // newer notes exactly like any other entry, instead of being recalculated (and
  // re-positioned, and re-randomized) fresh on every render.
  for (const note of notes) {
    const onDelete = async () => {
      await removeNote(note.id);
      await renderNotes();
    };

    if (note.type === "vibeCheck") {
      notesList.appendChild(renderVibeCheckItem(note, onDelete));
      continue;
    }

    const li = document.createElement("li");
    li.className = "note-swipe-wrap";

    const swipeBg = document.createElement("div");
    swipeBg.className = "note-swipe-bg";
    const swipeTrashBtn = document.createElement("button");
    swipeTrashBtn.className = "swipe-trash-btn";
    swipeTrashBtn.setAttribute("aria-label", "Delete note");
    const swipeTrashIcon = document.createElement("img");
    swipeTrashIcon.src = "assets/trash-icon.svg";
    swipeTrashIcon.alt = "";
    swipeTrashBtn.appendChild(swipeTrashIcon);
    swipeTrashBtn.addEventListener("click", onDelete);
    swipeBg.appendChild(swipeTrashBtn);

    const bubble = document.createElement("div");
    bubble.className = "note-bubble";

    const delBtn = document.createElement("button");
    delBtn.className = "note-delete";
    delBtn.setAttribute("aria-label", "Delete note");
    const delIcon = document.createElement("img");
    delIcon.src = "assets/trash-icon.svg";
    delIcon.alt = "";
    delBtn.appendChild(delIcon);
    delBtn.addEventListener("click", onDelete);

    const text = document.createElement("p");
    text.className = "note-text" + (note.transcript ? "" : " empty");
    text.textContent = noteDisplayText(note);

    const time = document.createElement("span");
    const tag = noteTag(note);
    time.className = "note-time";
    if (tag) {
      const tagLabel = document.createElement("span");
      tagLabel.className = "note-tag-label";
      tagLabel.tabIndex = 0;
      tagLabel.appendChild(document.createTextNode(tag));

      const tooltip = document.createElement("span");
      tooltip.className = "note-tag-tooltip";
      tooltip.textContent = noteTagTooltip(note);
      tagLabel.appendChild(tooltip);

      // Non-touch devices already get the tooltip on hover/focus via CSS alone (see
      // the `(hover: hover) and (pointer: fine)` rule) — this click handler is what
      // makes it work on tap for touch devices, which have no real hover state.
      tagLabel.addEventListener("click", (e) => {
        e.stopPropagation();
        const wasOpen = tagLabel.classList.contains("tooltip-open");
        closeOpenTagTooltip();
        if (!wasOpen) {
          tagLabel.classList.add("tooltip-open");
          openTagTooltip = tagLabel;
        }
      });

      time.appendChild(tagLabel);
      time.appendChild(document.createTextNode(`  •  ${formatTime(note.createdAt)}`));
    } else {
      time.textContent = formatTime(note.createdAt);
    }

    bubble.appendChild(delBtn);
    bubble.appendChild(text);
    bubble.appendChild(time);
    attachSwipeToDelete(bubble, swipeBg);

    li.appendChild(swipeBg);
    li.appendChild(bubble);
    notesList.appendChild(li);
  }
}

// One-time demo content loader — visit the app with ?seed=1 once to fill an empty
// list with 10 sample notes. Only fills if the list is currently empty, so it never
// overwrites or pads out real notes.
const DEMO_SEED_NOTES = [
  "Why do we park in driveways and drive on parkways.",
  "Pitch: a cereal that's just tiny spoons.",
  "Time is just a suggestion the sun is very committed to.",
  "Somewhere, a vending machine is judging someone right now.",
  "Horror movie idea: the WiFi just... stops.",
  "Nothing means anything, but pizza is still good.",
  "What if clouds are just the sky doodling.",
  "This is basically Twitter, except no one's watching.",
  "We're all just guessing. Some of us louder than others.",
  "Is a hot dog a sandwich or a personal problem.",
];

async function maybeSeedDemoNotes() {
  if (new URLSearchParams(location.search).get("seed") !== "1") return;
  const existing = await getAllNotes();
  if (existing.length > 0) return;

  for (let i = 0; i < DEMO_SEED_NOTES.length; i++) {
    await saveNote({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now() - i * 60000,
      transcript: DEMO_SEED_NOTES[i],
      issue: null,
      audioBlob: new Blob([], { type: "audio/webm" }),
    });
  }
  await maybeCreateVibeCheck();
  await renderNotes();
}

attachPullToRefresh(notesFeed, pullIndicator, pullSpinner, renderNotes);
renderNotes();
maybeSeedDemoNotes();
